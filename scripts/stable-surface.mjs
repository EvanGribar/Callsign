#!/usr/bin/env node
// The public names docs/compatibility.md promises for 1.x that no other compatibility record covers:
// error types, exit codes, config options, MCP tools, the GitHub Action's inputs and outputs, and the
// native runtime libraries. (Commands, `--json` fields and @callsign-dev/runtime exports are recorded per
// release in compat/cli-surface/ and compat/releases/.)
//
//   node scripts/stable-surface.mjs           compare the current code with compat/stable-surface.json
//   node scripts/stable-surface.mjs --write   record additions; refuses to drop or change anything
//
// Needs a built CLI (packages/cli/dist).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const RECORD = "compat/stable-surface.json";

/** Match `re` over `text`, returning capture group 1 of each match with whitespace collapsed. */
const all = (text, re) => [...text.matchAll(re)].map((m) => m[1].replace(/\s+/g, " ").trim());
const sorted = (list) => [...new Set(list)].sort();

/** Rows of the first Markdown table after `heading`: the backticked name in the first column. */
function tableKeys(markdown, heading) {
  const at = markdown.indexOf(heading);
  if (at < 0) throw new Error(`docs/cli.md has no "${heading}"`);
  const table = /(?:^\|.*\n)+/m.exec(markdown.slice(at))?.[0] ?? "";
  return all(table, /^\| `([^`]+)` \|/gm).filter((name) => !heading.includes(`\`${name}\``));
}

/** Names directly under a top-level `key:` of the (simple, two-space indented) action.yml, with their defaults. */
function yamlKeys(yaml, key) {
  const block = new RegExp(`^${key}:\\n((?:(?: .*)?\\n)+)`, "m").exec(yaml)?.[1] ?? "";
  return all(block, /^ {2}([a-z][a-z-]*:\n(?: {4,}.*\n?)*)/gm).map((entry) => {
    const fallback = / default: (.*)$/.exec(entry)?.[1];
    return entry.split(":")[0] + (fallback === undefined ? "" : ` = ${fallback}`);
  });
}

/** Every option of a JSON Schema object as `path: type or values = default`, following local `$ref`s. */
function schemaKeys(schema, node = schema, path = "") {
  const at = node.$ref ? { ...node.$ref.slice(2).split("/").reduce((o, k) => o[k], schema), ...node } : node;
  const own = path ? [`${path}: ${[at.const ?? at.enum ?? at.type ?? "any"].flat().join(" | ")}${"default" in at ? ` = ${JSON.stringify(at.default)}` : ""}`] : [];
  const variants = [...(at.anyOf ?? []), ...(at.oneOf ?? [])].flatMap((v) => schemaKeys(schema, v, path));
  const properties = Object.entries(at.properties ?? {}).flatMap(([k, v]) => schemaKeys(schema, v, path ? `${path}.${k}` : k));
  const entries = typeof at.additionalProperties === "object" ? schemaKeys(schema, at.additionalProperties, `${path}.*`) : [];
  return [...own, ...variants, ...properties, ...entries];
}

/** Exported names in Go's grouped `const (...)` and `var (...)` blocks. */
const goGroups = (go) => [...go.matchAll(/^(const|var) \(\n([\s\S]*?)^\)/gm)].flatMap((m) => all(m[2], /^\t([A-Z]\w*)/gm).map((name) => `${m[1]} ${name}`));

/** Public declarations of each native runtime library, as written in its one source file. */
function nativeRuntimes(read) {
  const python = read("runtimes/python/src/callsign/__init__.py");
  const exported = all(/__all__ = \[([^\]]*)\]/.exec(python)?.[1] ?? "", /"(\w+)"/g);
  const pythonDefs = new Map(all(python, /^(def \w+\([\s\S]*?\)(?: -> [^\n]+)?):$/gm).map((d) => [/def (\w+)/.exec(d)[1], d]));
  const go = read("runtimes/go/callsign/callsign.go");
  const jvm = read("runtimes/jvm/src/main/java/io/github/evangribar/callsign/Callsign.java");
  const dotnet = read("runtimes/dotnet/src/Callsign.Runtime/Callsign.cs").split(/^ {8}private sealed class /m)[0];
  const php = read("runtimes/php/src/callsign.php");
  const ruby = read("runtimes/ruby/lib/callsign.rb");
  return {
    python: exported.map((name) => pythonDefs.get(name) ?? name),
    go: [...all(go, /^((?:func [A-Z]\w*(?:\[.*?\])?\(.*?)|(?:(?:const|var) [A-Z]\w*)|(?:type [A-Z]\w* struct \{[^}]*\}))(?: = .*| \{.*)?$/gm), ...goGroups(go)],
    jvm: all(jvm, /^ {2}(public static [^={]+?)(?: =[^;]*;| \{)/gm),
    dotnet: all(dotnet, /^ {8}(public (?:static|const) [^\n]+)$/gm).map((d) => d.replace(/\) =>.*$/, ")").replace(/^([^(]+?) = .*$/, "$1")),
    // Lookup tables and `@internal` helpers are not part of the API.
    php: [...all(php, /^(const (?!TITLES)\w+)/gm), ...all(php, /^(function [^{]+?)$/gm)],
    ruby: [...all(ruby, /^ {2}((?!TITLES|CROCKFORD|MAX_DEPTH)[A-Z][A-Z_]+) =/gm), ...all(ruby, /^ {4}(def [^\n]+)$/gm)],
  };
}

export async function currentSurface(root = ROOT) {
  const read = (path) => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
  const cliDocs = read("docs/cli.md");
  const { TOOLS } = await import(pathToFileURL(join(root, "packages/cli/dist/mcp/server.js")).href);
  const action = read("action.yml");
  const config = JSON.parse(read("spec/schemas/config.schema.json"));
  const check = JSON.parse(read("spec/schemas/check-result.schema.json")).$defs;
  const surface = {
    exitCodes: tableKeys(cliDocs, "## Exit codes"),
    errorTypes: tableKeys(cliDocs, "| `error.type` | Meaning |"),
    checkIssueTypes: check.issue.properties.type.enum,
    checkFixActions: check.fixHint.properties.action.enum,
    configOptions: schemaKeys(config),
    mcpTools: TOOLS.flatMap((t) => [t.name, ...schemaKeys(t.inputSchema).map((p) => `${t.name}.${p}`), ...(t.inputSchema.required ?? []).map((p) => `${t.name}.${p} is required`)]),
    actionInputs: yamlKeys(action, "inputs"),
    actionOutputs: yamlKeys(action, "outputs"),
  };
  for (const [language, names] of Object.entries(nativeRuntimes(read))) surface[`runtime:${language}`] = names;
  return Object.fromEntries(Object.entries(surface).map(([k, v]) => [k, sorted(v)]));
}

/** @returns {{missing: string[], added: string[]}} */
export function compareSurface(recorded, current) {
  const list = (from, to) => Object.entries(from).flatMap(([group, names]) => names.filter((n) => !(to[group] ?? []).includes(n)).map((n) => `${group}: ${n}`));
  return { missing: list(recorded, current), added: list(current, recorded) };
}

if (process.argv[1] === import.meta.filename) {
  const current = await currentSurface();
  const write = process.argv.includes("--write");
  let recorded = {};
  try {
    recorded = JSON.parse(readFileSync(join(ROOT, RECORD), "utf8"));
  } catch (err) {
    if (!write || err.code !== "ENOENT") throw err;
  }
  const { missing, added } = compareSurface(recorded, current);
  if (missing.length) {
    console.error(`stable-surface: these are promised by docs/compatibility.md but are gone or changed:\n  ${missing.join("\n  ")}\nThat is a breaking change: restore them, or hold it for the next major version. If the change is one that page allows (a new optional parameter), edit ${RECORD} by hand.`);
    process.exit(1);
  }
  if (added.length && !write) {
    console.error(`stable-surface: new public names are not recorded:\n  ${added.join("\n  ")}\nThey become part of the 1.x promise. Run \`node scripts/stable-surface.mjs --write\` if you mean that.`);
    process.exit(1);
  }
  if (write) writeFileSync(join(ROOT, RECORD), `${JSON.stringify(current, null, 2)}\n`);
  console.log(`stable-surface: ${Object.values(current).flat().length} public names ok`);
}
