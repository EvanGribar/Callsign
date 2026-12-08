/**
 * Read a test run's report into { total, passed, failed, skipped, failures }.
 * `failures` holds stable test names, so runs before and after instrumentation
 * can be compared by name: a test that failed before is not counted as broken.
 */

/** Vitest `--reporter=json` (Jest-compatible). Files that fail to load count as one failure each. */
export function vitestJson(report, root = "") {
  const failures = [];
  const rel = (name) => (root && name.startsWith(root) ? name.slice(root.length + 1) : name).replaceAll("\\", "/");
  for (const f of report.testResults ?? []) {
    const failed = (f.assertionResults ?? []).filter((a) => a.status === "failed");
    for (const a of failed) failures.push(`${rel(f.name)} > ${a.fullName}`);
    if (f.status === "failed" && failed.length === 0) failures.push(`${rel(f.name)} (file failed)`);
  }
  return {
    total: report.numTotalTests ?? 0,
    passed: report.numPassedTests ?? 0,
    failed: failures.length,
    skipped: (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0),
    failures: failures.sort(),
  };
}

/** Mocha `--reporter json`. */
export function mochaJson(report) {
  const failures = (report.failures ?? []).map((f) => f.fullTitle).sort();
  return {
    total: report.stats?.tests ?? 0,
    passed: report.stats?.passes ?? 0,
    failed: failures.length,
    skipped: report.stats?.pending ?? 0,
    failures,
  };
}

/** node:test TAP output (also what borp prints with --reporter=tap). */
export function nodeTap(text) {
  const failures = [];
  const stack = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\s*)(not ok|ok) \d+ - (.*?)(?:\s+#\s*(SKIP|TODO).*)?$/.exec(line);
    if (m) {
      const depth = m[1].length / 4;
      stack.length = depth;
      stack[depth] = m[3];
      if (m[2] === "not ok" && !m[4]) failures.push(stack.slice(0, depth + 1).join(" > "));
      continue;
    }
    const sub = /^(\s*)# Subtest: (.*)$/.exec(line);
    if (sub) {
      const depth = sub[1].length / 4;
      stack.length = depth;
      stack[depth] = sub[2];
    }
  }
  const count = (key) => Number(new RegExp(`^# ${key} (\\d+)`, "m").exec(text)?.[1] ?? 0);
  // A parent fails when a subtest fails; keep only the innermost names.
  const leaves = failures.filter((f) => !failures.some((o) => o !== f && o.startsWith(`${f} > `)));
  return { total: count("tests"), passed: count("pass"), failed: count("fail"), skipped: count("skipped") + count("todo"), failures: [...new Set(leaves)].sort() };
}

export const REPORTERS = { "vitest-json": vitestJson, "mocha-json": mochaJson, "node-tap": nodeTap };
