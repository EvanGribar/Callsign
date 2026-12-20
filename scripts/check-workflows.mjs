#!/usr/bin/env node
// Static checks for the repository's GitHub Actions workflows (and action.yml). Run in CI.
//   1. every third-party `uses:` is pinned to a full 40-character commit SHA (a tag can be moved);
//   2. every workflow declares top-level `permissions:` (no implicit, possibly write-all, token);
//   3. no `pull_request_target` trigger (it runs with secrets against untrusted code);
//   4. no `${{ github.event.* }}` / `github.head_ref` interpolated straight into a `run:` script
//      (script injection): pass it through `env:` instead.
// The checks are line-based so the script needs no YAML dependency. `--root <dir>` is for tests.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const argRoot = process.argv.indexOf("--root");
const root = argRoot > 0 ? resolve(process.argv[argRoot + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Returns a list of problem strings for one workflow file's text. */
export function checkWorkflow(name, text) {
  const problems = [];
  const lines = text.split("\n");
  if (!/^permissions:/m.test(text)) problems.push(`${name}: no top-level "permissions:" (set "permissions: {}" or "contents: read")`);
  // Repository YAML style only: block mappings, two spaces per level, plain job IDs.
  // Reusable workflow callers cannot specify timeout-minutes. Check the called jobs instead.
  const content = lines.filter(line => !/^\s*(#|$)/.test(line)).map(line => line.trimEnd());
  const block = (key) => {
    const start = content.indexOf(key + ":");
    if (start < 0) return [];
    const body = [];
    for (const line of content.slice(start + 1)) {
      if (!line.startsWith(" ")) break;
      body.push(line);
    }
    return body;
  };
  const concurrency = block("concurrency");
  for (const key of ["group", "cancel-in-progress"]) {
    if (!concurrency.some(line => line.startsWith("  " + key + ": ") && !/^\s*(#|$)/.test(line.split(":").slice(1).join(":")))) {
      problems.push(name + ": missing top-level concurrency: " + key);
    }
  }
  const onBlock = block("on");
  let hasWorkflowCall = false;
  let hasPushTags = false;
  let trigger;
  for (const line of onBlock) {
    const m = /^  ([\w-]+)\s*:/.exec(line);
    if (m) {
      trigger = m[1];
      if (trigger === "workflow_call") hasWorkflowCall = true;
    } else if (trigger === "push" && /^    tags\s*:/.test(line)) {
      hasPushTags = true;
    }
  }
  const groupLine = concurrency.find(line => line.startsWith("  group: "));
  const groupValue = groupLine ? groupLine.slice("  group: ".length).replace(/\s+#.*$/, "") : "";
  if (hasWorkflowCall && hasPushTags && /\binputs\./.test(groupValue) && /\bgithub\.ref\b/.test(groupValue)) {
    problems.push(`${name}: concurrency.group mixes inputs.* with github.ref (use github.ref_name for consistent tag keys across workflow_call and push tag triggers)`);
  }
  const jobs = block("jobs");
  if (!jobs.length) problems.push(name + ": expected jobs: block");
  let job;
  for (const line of [...jobs, "  end:"]) {
    if (/^  \S/.test(line)) {
      if (job) problems.push(name + ": missing timeout-minutes for " + job);
      job = line.trim();
      if (!/^[\w-]+:\s*(?:#.*)?$/.test(job)) problems.push(name + ": unsupported job mapping " + job);
    } else if (/^    (?:uses:\s+[^#\s]|timeout-minutes:\s+[1-9]\d*\s*(?:#.*)?$)/.test(line)) job = undefined;
  }
  let inRun = false;
  let runIndent = 0;
  lines.forEach((raw, i) => {
    const line = raw.replace(/\s+#.*$/, "");
    const at = `${name}:${i + 1}`;
    const uses = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(line);
    if (uses) {
      const ref = uses[1].replace(/^["']|["']$/g, "");
      const local = ref.startsWith("./");
      if (!local && !/@[0-9a-f]{40}$/.test(ref)) problems.push(`${at}: "${ref}" is not pinned to a full commit SHA`);
    }
    if (/^\s*pull_request_target\s*:?/.test(line) || /\[.*pull_request_target.*\]/.test(line)) problems.push(`${at}: pull_request_target is not allowed`);
    const indent = raw.length - raw.trimStart().length;
    if (inRun && raw.trim() !== "" && indent <= runIndent) inRun = false;
    const runStart = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(raw);
    if (runStart) {
      runIndent = runStart[1].length + (raw.trimStart().startsWith("- ") ? 2 : 0);
      inRun = /^[|>]/.test(runStart[2]);
      if (!inRun && /\$\{\{\s*(github\.event\.|github\.(?:head_ref|base_ref))/.test(runStart[2])) problems.push(`${at}: untrusted expression inside run: (use env:)`);
    } else if (inRun && /\$\{\{\s*(github\.event\.|github\.(?:head_ref|base_ref))/.test(raw)) {
      problems.push(`${at}: untrusted expression inside run: (use env:)`);
    }
  });
  return problems;
}

export function checkAll(dir) {
  const wf = join(dir, ".github/workflows");
  const files = existsSync(wf) ? readdirSync(wf).filter((f) => /\.ya?ml$/.test(f)).map((f) => join(wf, f)) : [];
  const problems = files.flatMap((f) => checkWorkflow(`.github/workflows/${f.split(/[\\/]/).pop()}`, readFileSync(f, "utf8")));
  for (const a of ["action.yml"]) {
    const p = join(dir, a);
    if (existsSync(p)) {
      for (const m of readFileSync(p, "utf8").matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) {
        if (!m[1].startsWith("./") && !/@[0-9a-f]{40}$/.test(m[1])) problems.push(`${a}: "${m[1]}" is not pinned to a full commit SHA`);
      }
    }
  }
  return { files: files.length, problems };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { files, problems } = checkAll(root);
  if (files === 0) problems.push("no workflows found");
  if (problems.length) {
    console.error(`check-workflows: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`check-workflows: ${files} workflows ok`);
}
