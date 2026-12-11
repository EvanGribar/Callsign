// Model-free validation of every task in every group. Run in CI.
//
// For each task x group it proves that:
//   1. the visible test suite passes with the bug seeded (the bug is not given away by tests),
//   2. the hidden scenario fails with HTTP 500 and the expected public code for the group,
//   3. the hidden acceptance tests fail on the buggy code,
//   4. the reference fix (reverse patch) makes the acceptance and visible tests pass,
//   5. in group C, `callsign check` passes on the workspace the agent receives.

import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { applyPatches, prepareWorkspace, registeredLocations, sameTarget, suiteOf, callsignCheck, runAcceptance, runScenario, runVisibleTests, publicCodeFor } from "./workspace.mjs";

export function validateTasks({ tasks, groups, log = console.log }) {
  const root = mkdtempSync(join(tmpdir(), "callsign-bench-validate-"));
  const cacheDir = join(root, "_cache");
  const failures = [];
  const rows = [];
  const targets = new Set();
  try {
    for (const task of tasks) {
      const key = `${task.target.file}|${task.target.symbol ?? ""}|${task.target.message}`;
      if (targets.has(key)) failures.push(`${task.id}: target is shared with another task`);
      targets.add(key);
      for (const group of groups) {
        const ws = join(root, `${task.id}-${group}`);
        const problems = [];
        let info;
        try {
          info = prepareWorkspace({ task, group, dest: ws, cacheDir });
          const visible = runVisibleTests(ws);
          if (!visible.ok) problems.push(`visible tests fail with the bug seeded:\n${tail(visible.stdout + visible.stderr)}`);
          const res = runScenario(ws, task);
          if (res.error) problems.push(`scenario crashed: ${res.error}`);
          else {
            if (res.status !== 500) problems.push(`scenario returned ${res.status}, expected 500`);
            const code = res.body?.code;
            if (code !== info.publicCode) problems.push(`scenario code ${code} != expected ${info.publicCode}`);
          }
          const before = runAcceptance(ws, task);
          if (before.hidden.ok) problems.push("hidden acceptance tests pass on the buggy code");
          if (group === "C") {
            const check = callsignCheck(ws);
            if (!check.ok) problems.push(`callsign check fails: ${JSON.stringify(check.json?.problems ?? check.json)}`);
          }
          applyPatches(ws, task.patches, { reverse: true });
          const after = runAcceptance(ws, task);
          if (!after.hidden.ok) problems.push(`reference fix fails hidden tests:\n${tail(after.hidden.stdout + after.hidden.stderr)}`);
          if (!after.visible.ok) problems.push(`reference fix fails visible tests:\n${tail(after.visible.stdout + after.visible.stderr)}`);
        } catch (err) {
          problems.push(String(err?.stack ?? err));
        } finally {
          rmSync(ws, { recursive: true, force: true });
        }
        log(`${problems.length ? "FAIL" : "ok  "} ${task.id} ${group}${info ? `  code=${info.publicCode ?? "(none)"}` : ""}`);
        for (const p of problems) failures.push(`${task.id} ${group}: ${p}`);
        rows.push({ task: task.id, group, ok: problems.length === 0 });
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return { failures, rows };
}

/**
 * Static property of the information each group receives, not an agent result: how many
 * registered error locations are consistent with the public code alone.
 */
export function candidateSites(tasks, groups) {
  return tasks.map((task) => {
    const all = registeredLocations(suiteOf(task));
    const target = all.find((l) => sameTarget(l, task.target));
    const row = { task: task.id };
    for (const group of groups) {
      const code = publicCodeFor(group, target);
      row[group] = code === undefined ? all.length : all.filter((l) => publicCodeFor(group, l) === code).length;
    }
    return row;
  });
}

function tail(text, lines = 25) {
  return text.split("\n").slice(-lines).join("\n");
}
