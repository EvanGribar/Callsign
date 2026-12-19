import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { withCleanup } from "../lib/cleanup.mjs";

test("preserves subprocess status when removal also fails", async () => {
  let retries;
  await assert.rejects(withCleanup("fixture", () => {
    execFileSync(process.execPath, ["-e", "process.exit(23)"]);
  }, (_, options) => {
    retries = options.maxRetries;
    throw new Error("EPERM");
  }), { status: 23 });
  assert.ok(retries > 0);
});

test("reports cleanup failure after success", async () => {
  await assert.rejects(withCleanup("fixture", async () => 1, () => {
    throw new Error("EPERM");
  }), /EPERM/);
});
