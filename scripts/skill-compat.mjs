#!/usr/bin/env node
// Keeps the agent skills honest about which Callsign CLI they can rely on.
//
// Skills.sh installs skills from the repository's main branch, while the CLI an agent installs
// comes from a tagged release. Commands merged after the last release therefore show up in the
// skills before they exist in the CLI the agent installed. This script closes that gap:
//
//   1. Every `callsign <command> [--flag]` written in a skill or in docs/agents.md must exist in the
//      CLI built from this checkout (so the docs never describe something that is not there).
//   2. compat/cli-surface/<version>.json records the commands and flags each release shipped. The
//      current CLI must still contain all of them (backwards compatibility).
//   3. skills/*/references/cli-versions.md is generated from those records. It says, for each
//      command and flag, the first release that shipped it, or "unreleased". Agents read it and
//      refuse to rely on a feature their installed CLI (`callsign --version`) predates.
//
// The release workflow runs `--write --snapshot` on the release PR, which records the new
// release's surface and turns every "unreleased" row into that version.
//
// Usage: node scripts/skill-compat.mjs [--write] [--snapshot] [--bin <bin.js>]
//   Build the CLI first. --bin checks another build, for example the one installed from a tarball.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readSurface } from "./cli-surface.mjs";

const root = resolve(import.meta.dirname, "..");
const write = process.argv.includes("--write") && !process.argv.includes("--bin");
const snapshot = process.argv.includes("--snapshot");
const problems = [];
const expect = (cond, msg) => cond || problems.push(msg);

const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
const binArg = process.argv.indexOf("--bin");
const bin = binArg > 0 ? resolve(process.argv[binArg + 1]) : join(root, "packages/cli/dist/bin.js");
if (!existsSync(bin)) throw new Error(`${bin} not found. Build the CLI first: pnpm build`);
const current = readSurface(bin);
expect(
  current.version === version,
  `the CLI at ${bin} prints ${current.version}, but packages/cli/package.json says ${version}`,
);

// 1. Release records.
const surfaceDir = join(root, "compat/cli-surface");
if (snapshot) {
  mkdirSync(surfaceDir, { recursive: true });
  writeFileSync(join(surfaceDir, `${version}.json`), JSON.stringify({ ...current, version }, null, 2) + "\n");
}
const byVersion = (a, b) => a.localeCompare(b, undefined, { numeric: true });
const releases = readdirSync(surfaceDir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.slice(0, -5))
  .sort(byVersion)
  .map((v) => ({ version: v, surface: JSON.parse(readFileSync(join(surfaceDir, `${v}.json`), "utf8")) }));
const features = (s) =>
  new Set([...Object.keys(s.commands), ...Object.entries(s.commands).flatMap(([c, fl]) => fl.map((f) => `${c} ${f}`))]);
expect(
  releases.some((r) => r.version === version),
  `compat/cli-surface/${version}.json is missing: run \`node scripts/skill-compat.mjs --write --snapshot\` and commit the new file`,
);
const now = features(current);
for (const r of releases)
  for (const f of features(r.surface))
    expect(now.has(f), `\`callsign ${f}\` shipped in ${r.version} but the current CLI no longer has it`);
const since = (f) => releases.find((r) => features(r.surface).has(f))?.version ?? "unreleased";

// 2. Everything the skills and agent docs tell an agent to run must exist.
const skillsDir = join(root, "skills");
const skillNames = readdirSync(skillsDir).filter((d) => existsSync(join(skillsDir, d, "SKILL.md")));
const docs = [];
const walk = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(dir, e.name));
    else if (e.name.endsWith(".md") && e.name !== "cli-versions.md") docs.push(join(dir, e.name));
  }
};
for (const s of skillNames) walk(join(skillsDir, s));
docs.push(join(root, "docs/agents.md"));
const mentioned = new Set();
for (const file of docs) {
  const text = readFileSync(file, "utf8");
  const fragments = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)]
    .flatMap((m) => m[1].split("\n"))
    .concat([...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]));
  for (const frag of fragments) {
    for (const m of frag.matchAll(/(?:^|[\s(])callsign\s+([a-z][a-z-]*)((?:\s+[^\s|&;#]+)*)/g)) {
      const cmd = m[1];
      if (!/^[a-z]/.test(cmd) || /^(skill|config|registry|json|cli|runtime)$/.test(cmd)) continue;
      const where = `${file.slice(root.length + 1)}: \`callsign ${cmd}\``;
      if (!(cmd in current.commands)) {
        problems.push(`${where} is not a command of this CLI`);
        continue;
      }
      mentioned.add(cmd);
      for (const f of m[2].matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)) {
        if (f[1] === "--help" || current.global.includes(f[1])) continue;
        if (current.commands[cmd].includes(f[1])) mentioned.add(`${cmd} ${f[1]}`);
        else problems.push(`${where} uses ${f[1]}, which this command does not have`);
      }
    }
  }
}

// 3. The generated version table, shipped inside each skill.
const latest = releases.at(-1)?.version;
const rows = [...now].sort().map((f) => `| \`callsign ${f}\` | ${since(f)} |`);
const table = `# Which Callsign version has which command

Generated by \`scripts/skill-compat.mjs\` from the commands each release shipped. Do not edit.

Read \`cliVersion\` from any normal \`--json\` response (or run \`callsign --version\` on older CLIs
that omit \`cliVersion\`). Consult this table only when a command or option fails with "unknown
command" or "unknown option", or when \`cliVersion\` is older than the feature you need. Do not
improvise or work around it: upgrade first (see "Upgrade" in the \`callsign-setup\` skill), or tell
the user. Rows marked \`unreleased\` are on the main branch but in no release yet: do not rely on
them, and do not install Callsign from anything but a release.

Latest release this table knows: ${latest}

| Command or option | First release |
| --- | --- |
${rows.join("\n")}
`;
for (const s of skillNames) {
  const dest = join(skillsDir, s, "references/cli-versions.md");
  if (write) {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, table);
  }
  expect(
    existsSync(dest) && readFileSync(dest, "utf8").replace(/\r\n/g, "\n") === table,
    `skills/${s}/references/cli-versions.md is out of date (run: node scripts/skill-compat.mjs --write)`,
  );
}

if (problems.length) {
  console.error([...new Set(problems)].map((p) => `skill-compat: ${p}`).join("\n"));
  process.exit(1);
}
console.log(
  `skill-compat: ${mentioned.size} documented commands and options exist in the CLI (${version}); ${releases.length} release record(s) still satisfied.`,
);
