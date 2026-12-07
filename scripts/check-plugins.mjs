#!/usr/bin/env node
// Keeps the agent plugin in plugins/callsign in step with the rest of the repository.
//
// The skills in skills/ are the source of truth (Skills.sh installs them from there). The
// Claude Code and Codex plugins need their own copy inside the plugin directory, because a
// plugin is installed as a self-contained directory. This script checks that:
//   - plugins/callsign/skills/<name>/SKILL.md matches skills/<name>/SKILL.md for every skill;
//   - both plugin manifests carry the packages' version, and every name is "callsign";
//   - both marketplaces point at plugins/callsign.
//
// Usage: node scripts/check-plugins.mjs          (check; exit 1 on drift)
//        node scripts/check-plugins.mjs --write  (copy the skills into the plugin first)
import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const write = process.argv.includes("--write");
const problems = [];
const json = (p) => JSON.parse(readFileSync(join(root, p), "utf8"));
const expect = (cond, msg) => cond || problems.push(msg);

const skills = readdirSync(join(root, "skills")).filter((d) => existsSync(join(root, "skills", d, "SKILL.md")));
const pluginSkills = join(root, "plugins/callsign/skills");
if (write) {
  rmSync(pluginSkills, { recursive: true, force: true });
  for (const s of skills) cpSync(join(root, "skills", s), join(pluginSkills, s), { recursive: true });
}
const copied = existsSync(pluginSkills) ? readdirSync(pluginSkills) : [];
for (const s of skills) {
  const src = readFileSync(join(root, "skills", s, "SKILL.md"), "utf8");
  const dest = join(pluginSkills, s, "SKILL.md");
  expect(existsSync(dest) && readFileSync(dest, "utf8") === src, `plugins/callsign/skills/${s}/SKILL.md differs from skills/${s}/SKILL.md`);
  expect(new RegExp(`^---\\n[\\s\\S]*?^name: ${s}$`, "m").test(src), `skills/${s}/SKILL.md frontmatter name must be "${s}"`);
}
for (const s of copied) expect(skills.includes(s), `plugins/callsign/skills/${s} has no source in skills/`);

const version = json("packages/runtime/package.json").version;
expect(json("packages/cli/package.json").version === version, "@callsign/cli and @callsign/runtime versions differ");
for (const p of ["plugins/callsign/.claude-plugin/plugin.json", "plugins/callsign/plugin.json"]) {
  const m = json(p);
  expect(m.name === "callsign", `${p}: name must be "callsign"`);
  expect(m.version === version, `${p}: version ${m.version} must match the packages (${version})`);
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
  console.error("\nRun `pnpm plugins:sync` to copy the skills into the plugin.");
  process.exit(1);
}
console.log(`Plugins OK: callsign ${version}, skills ${skills.join(", ")}`);
