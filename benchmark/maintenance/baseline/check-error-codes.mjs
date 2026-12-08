// The "homemade lint" baseline: the kind of script a team writes when it maintains error codes
// by hand. It is deliberately reasonable, not a straw man. It checks that
//   1. every `throw` in src/ wraps its error in coded(..., "CODE"),
//   2. no code is used twice in src/,
//   3. every code in src/ has an entry in error-codes.json,
//   4. every active entry in error-codes.json is still used in src/.
// It does not parse code, so it cannot tell which function an error is in, and it does not
// compare the catalog's file, function or message fields with the source.
//
// Usage: node check-error-codes.mjs <project-dir> [--json]
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function lintErrorCodes(root) {
  const issues = [];
  const uses = new Map();
  for (const file of listTs(join(root, "src"))) {
    const rel = relative(root, file).split("\\").join("/");
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (!/\bthrow\b/.test(line)) return;
        const m = /coded\(.*,\s*"([A-Z][A-Z0-9_]*)"\)/.exec(line);
        if (!m) {
          issues.push({ type: "missing-code", file: rel, line: i + 1 });
          return;
        }
        if (!uses.has(m[1])) uses.set(m[1], []);
        uses.get(m[1]).push({ file: rel, line: i + 1 });
      });
  }
  for (const [code, sites] of uses) if (sites.length > 1) issues.push({ type: "duplicate-code", code, sites });
  const catalog = JSON.parse(readFileSync(join(root, "error-codes.json"), "utf8"));
  for (const code of uses.keys()) if (!catalog[code]) issues.push({ type: "not-in-catalog", code });
  for (const [code, entry] of Object.entries(catalog)) {
    if (entry.status !== "retired" && !uses.has(code)) issues.push({ type: "unused-catalog-entry", code });
  }
  return issues;
}

function listTs(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listTs(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const issues = lintErrorCodes(process.argv[2] ?? ".");
  if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: issues.length === 0, issues }, null, 2));
  else for (const i of issues) console.log(`${i.type}: ${i.code ?? `${i.file}:${i.line}`}`);
  process.exit(issues.length === 0 ? 0 : 1);
}
