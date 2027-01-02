#!/usr/bin/env node
// Keeps the agent plugin in plugins/callsign in step with the rest of the repository.
//
// The skills in skills/ are the source of truth (Skills.sh installs them from there). The
// Claude Code and Codex plugins need their own copy inside the plugin directory, because a
// plugin is installed as a self-contained directory. This script checks that:
//   - plugins/callsign/skills/<name>/SKILL.md matches skills/<name>/SKILL.md for every skill;
//   - both plugin manifests carry the packages' version, and every name is "callsign";
//   - both marketplaces point at plugins/callsign;
//   - the versioned release URLs in the install docs and the setup skill name the current version;
//   - the plugin meets the Claude and Codex directory listing rules (README, icon, field lengths).
//
// release-please bumps the package and plugin manifests itself. The release-please workflow then
// runs this script with --write on the release PR, which rewrites the versioned URLs and re-syncs
// the plugin's copy of the skills.
//
// Usage: node scripts/check-plugins.mjs          (check; exit 1 on drift)
//        node scripts/check-plugins.mjs --write  (copy the skills into the plugin first)
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const write = process.argv.includes("--write");
const problems = [];
const json = (p) => JSON.parse(readFileSync(join(root, p), "utf8"));
const expect = (cond, msg) => cond || problems.push(msg);

// Versioned release URLs in docs. release-please's generic updater replaces only the first version
// on a line, and these lines carry two (the tag and the file name), so this script owns them.
const version = json("packages/runtime/package.json").version;
const versionedDocs = ["README.md", "docs/install.md", "docs/languages.md", "docs/ci.md", "docs/github-action.md", "docs/security.md", "skills/callsign-setup/SKILL.md", "skills/callsign-setup/references/manual-setup.md", "runtimes/python/README.md"];
const SEMVER = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`;
const versionPatterns = [
  new RegExp(String.raw`(releases/download/v)(${SEMVER})(/)`, "g"),
  new RegExp(String.raw`(callsign-(?:cli|runtime)-)(${SEMVER})(\.tgz)`, "g"),
  new RegExp(String.raw`(callsign-cli-bundle-)(${SEMVER})(\.mjs)`, "g"),
  new RegExp(String.raw`(callsign_runtime-)(${SEMVER})(-py3-none-any\.whl)`, "g"),
  new RegExp(String.raw`(callsign-runtime-(?:jvm-|php-)?)(${SEMVER})(\.(?:jar|pom|zip|gem))`, "g"),
  new RegExp(String.raw`(Callsign\.Runtime\.)(${SEMVER})(\.nupkg)`, "g"),
  new RegExp(String.raw`(io\.github\.evangribar:callsign-runtime:)(${SEMVER})()`, "g"),
  new RegExp(String.raw`(\x22callsign/runtime\x22,\s*\x22version\x22: \x22)(${SEMVER})(\x22)`, "g"),
  new RegExp(String.raw`(\x22callsign/runtime\x22: \x22)(${SEMVER})(\x22)`, "g"),
  new RegExp(String.raw`(require callsign/runtime:)(${SEMVER})(\b)`, "g"),
  new RegExp(String.raw`(add package Callsign\.Runtime --version )(${SEMVER})(\b)`, "g"),
  new RegExp(String.raw`(runtimes/go/callsign/v)(${SEMVER})(\b)`, "g"),
  new RegExp(String.raw`(Callsign@v)(${SEMVER})(\b)`, "g"),
  new RegExp(String.raw`(runtimes/go/callsign@v)(${SEMVER})(\b)`, "g"),
  new RegExp(String.raw`(\bgo get \.\.\.@v)(${SEMVER})(\b)`, "g"),
  new RegExp(String.raw`(\bfor \x60?v)(${SEMVER})(\b)`, "g"),
  new RegExp(String.raw`(gh release download v)(${SEMVER})(\b)`, "g"),
  new RegExp(String.raw`(\bV=|CALLSIGN_VERSION(?:=|: \x22))(${SEMVER})()`, "g"),
  new RegExp(String.raw`(\brev: v)(${SEMVER})(\b)`, "g"),
];
for (const doc of versionedDocs) {
  const path = join(root, doc);
  const before = readFileSync(path, "utf8");
  let after = before;
  for (const re of versionPatterns) after = after.replace(re, (_, a, _v, b) => `${a}${version}${b}`);
  if (write && after !== before) writeFileSync(path, after);
  const stale = new Set();
  for (const re of versionPatterns) for (const m of (write ? after : before).matchAll(re)) if (m[2] !== version) stale.add(m[2]);
  expect(stale.size === 0, `${doc} shows release ${[...stale].join(", ")}, expected ${version}`);
}

const skills = readdirSync(join(root, "skills")).filter((d) => existsSync(join(root, "skills", d, "SKILL.md")));
const pluginSkills = join(root, "plugins/callsign/skills");
if (write) {
  rmSync(pluginSkills, { recursive: true, force: true });
  for (const s of skills) cpSync(join(root, "skills", s), join(pluginSkills, s), { recursive: true });
}
const copied = existsSync(pluginSkills) ? readdirSync(pluginSkills) : [];
const lf = (text) => text.replace(/\r\n/g, "\n");
const filesUnder = (dir, base = dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name), base) : [join(dir, e.name).slice(base.length + 1)]));
for (const s of skills) {
  // A core.autocrlf checkout turns LF into CRLF: match and compare on LF so the checks hold on Windows.
  const src = lf(readFileSync(join(root, "skills", s, "SKILL.md"), "utf8"));
  // The whole skill folder (SKILL.md and references/) must match, file for file.
  for (const f of filesUnder(join(root, "skills", s))) {
    const dest = join(pluginSkills, s, f);
    expect(existsSync(dest) && lf(readFileSync(dest, "utf8")) === lf(readFileSync(join(root, "skills", s, f), "utf8")), `plugins/callsign/skills/${s}/${f} differs from skills/${s}/${f}`);
  }
  if (existsSync(join(pluginSkills, s))) for (const f of filesUnder(join(pluginSkills, s))) expect(existsSync(join(root, "skills", s, f)), `plugins/callsign/skills/${s}/${f} has no source in skills/${s}`);
  expect(new RegExp(`^---\\n[\\s\\S]*?^name: ${s}$`, "m").test(src), `skills/${s}/SKILL.md frontmatter name must be "${s}"`);
}
for (const s of copied) expect(skills.includes(s), `plugins/callsign/skills/${s} has no source in skills/`);

expect(json("package.json").version === version, "the root package.json version (release-please's source) must match the packages");
expect(json("packages/cli/package.json").version === version, "@callsign-dev/cli and @callsign-dev/runtime versions differ");
for (const [runtimeFile, re] of [
  ["runtimes/python/pyproject.toml", /^(version\s*=\s*")([^"]+)(")/m],
  ["runtimes/python/src/callsign/__init__.py", /^(__version__\s*=\s*")([^"]+)(")/m],
  ["runtimes/jvm/pom.xml", /(<artifactId>callsign-runtime<\/artifactId>\r?\n\s*<version>)([^<]+)(<\/version>)/],
  ["runtimes/dotnet/src/Callsign.Runtime/Callsign.Runtime.csproj", /^(\s*<Version>)([^<]+)(<\/Version>)/m],
  ["runtimes/ruby/callsign-runtime.gemspec", /^(\s*spec\.version\s*=\s*")([^"]+)(")/m],
  ["runtimes/ruby/lib/callsign.rb", /^(\s*VERSION\s*=\s*")([^"]+)(")/m],
]) {
  const path = join(root, runtimeFile);
  const before = readFileSync(path, "utf8");
  const after = before.replace(re, `$1${version}$3`);
  if (write && after !== before) writeFileSync(path, after);
  const actual = re.exec(write ? after : before)?.[2];
  expect(actual === version, `${runtimeFile}: version ${actual} must match the packages (${version})`);
}
for (const p of ["plugins/callsign/.claude-plugin/plugin.json", "plugins/callsign/plugin.json"]) {
  const m = json(p);
  expect(m.name === "callsign", `${p}: name must be "callsign"`);
  expect(m.version === version, `${p}: version ${m.version} must match the packages (${version})`);
}

// Directory listing rules, so a manifest edit can't silently break a submission.
// Anthropic's directory needs a README in the plugin folder and a square PNG icon; OpenAI's
// plugin directory caps displayName and shortDescription at 30 characters and needs both icons.
const pluginDir = "plugins/callsign";
expect(existsSync(join(root, pluginDir, "README.md")), `${pluginDir}/README.md is required by the Claude plugin directory`);
expect(existsSync(join(root, pluginDir, "assets/icon.png")), `${pluginDir}/assets/icon.png is required as the listing icon`);
const ui = json(`${pluginDir}/plugin.json`).extensions?.["com.openai"]?.interface ?? {};
for (const field of ["displayName", "shortDescription"]) {
  expect(typeof ui[field] === "string" && ui[field].length > 0 && ui[field].length <= 30, `${pluginDir}/plugin.json interface.${field} must be 1-30 characters for the Codex directory`);
}
expect((ui.defaultPrompt ?? []).length <= 3 && (ui.defaultPrompt ?? []).every((p) => p.length <= 128), `${pluginDir}/plugin.json interface.defaultPrompt allows at most 3 prompts of 128 characters`);
for (const field of ["composerIcon", "logo"]) {
  expect(typeof ui[field] === "string" && existsSync(join(root, pluginDir, ui[field])), `${pluginDir}/plugin.json interface.${field} must point to a file in the plugin`);
}

const claude = json(".claude-plugin/marketplace.json");
expect(claude.plugins?.some((e) => e.name === "callsign" && e.source === "./plugins/callsign"), ".claude-plugin/marketplace.json must list callsign at ./plugins/callsign");
const codex = json(".agents/plugins/marketplace.json");
expect(
  codex.plugins?.some((e) => e.name === "callsign" && e.source?.source === "local" && e.source?.path === "./plugins/callsign" && e.policy?.installation && e.policy?.authentication && e.category),
  ".agents/plugins/marketplace.json must list callsign at ./plugins/callsign with policy and category",
);

if (problems.length) {
  console.error(problems.map((p) => `✗ ${p}`).join("\n"));
  console.error("\nRun `pnpm plugins:sync` to update the versioned URLs and copy the skills into the plugin.");
  process.exit(1);
}
console.log(`Plugins OK: callsign ${version}, skills ${skills.join(", ")}`);
