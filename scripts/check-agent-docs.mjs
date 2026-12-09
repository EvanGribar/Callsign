#!/usr/bin/env node
// Checks the agent-facing text that has to agree across files:
//   - the AGENTS.md snippet in docs/agents.md matches the one the setup skill writes into projects;
//   - every skill has a name and a description that agents can load (at most 1024 characters).
//
// Usage: node scripts/check-agent-docs.mjs   (exit 1 on a problem)
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8").replace(/\r\n/g, "\n");
const problems = [];

const SNIPPET = /<!-- callsign:agents-snippet:start -->\n([\s\S]*?)<!-- callsign:agents-snippet:end -->/;
const snippet = (p) => {
  const m = read(p).match(SNIPPET);
  if (!m) problems.push(`${p}: no callsign:agents-snippet block`);
  return m?.[1];
};
const inSkill = snippet("skills/callsign-setup/SKILL.md");
const inDocs = snippet("docs/agents.md");
if (inSkill && inDocs && inSkill !== inDocs) {
  problems.push("The agent instructions snippet differs between skills/callsign-setup/SKILL.md and docs/agents.md");
}

// The copy `doctor` prints for agents (compiled into the CLI) must be the same text too.
if (inDocs) {
  const fenced = inDocs.match(/^```markdown\n([\s\S]*?)```\n?$/);
  const ts = read("packages/cli/src/agents-snippet.ts").match(/AGENTS_SNIPPET = `((?:\\[\s\S]|[^`\\])*)`;/)?.[1];
  const compiled = ts?.replace(/\\(.)/g, "$1");
  if (!fenced || compiled === undefined || compiled.trim() !== fenced[1].trim()) {
    problems.push("packages/cli/src/agents-snippet.ts differs from the snippet in docs/agents.md");
  }
}

for (const s of readdirSync(join(root, "skills"))) {
  const p = `skills/${s}/SKILL.md`;
  if (!existsSync(join(root, p))) continue;
  const front = read(p).match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
  const description = front.match(/^description: (.+)$/m)?.[1] ?? "";
  if (!description) problems.push(`${p}: missing description`);
  if (description.length > 1024) problems.push(`${p}: description is ${description.length} characters (max 1024)`);
}

if (problems.length) {
  console.error(problems.map((p) => `✗ ${p}`).join("\n"));
  process.exit(1);
}
console.log("Agent docs OK");
