// Runs the public demo exactly as a visitor would (`node run.mjs`) and checks that the story
// it tells is intact: one code from Act 1 to the finale, the agent's check/generate beat, and
// the refactor in Act 3. The demo itself asserts every underlying claim (real server, real
// CLI); this test guards the presentation. Needs the built CLI: `pnpm build` first (the
// root `demo:test` script does both).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

test(
  "public demo plays all three acts with one surviving code",
  { timeout: 180_000 },
  () => {
    const r = spawnSync(process.execPath, [join(here, "../run.mjs"), "--no-color"], {
      cwd: here,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    assert.equal(r.status, 0, `demo exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    const out = r.stdout;
    for (const marker of [
      "ACT 1 - A shopper pays, and it fails",
      "ACT 2 - The agent is handed the code",
      "ACT 3 - Three months later: the app changes, the code does not",
      "callsign check: pass",
      "Demo passed:",
    ]) {
      assert.ok(out.includes(marker), `output should contain: ${marker}`);
    }

    const code = /remember this code: (STORE-[0-9A-F]{8})/.exec(out)?.[1];
    assert.ok(code, "setup should remember one code");
    // The same code: what the shopper saw, what the agent inspected, and the finale.
    assert.ok(out.includes(`Error code: ${code} (incident `), "Act 1 shopper sees the code");
    assert.ok(out.includes(`callsign inspect ${code} --json`), "Act 2 agent resolves the code");
    assert.ok(out.includes(`still sees today: ${code}`), "finale confirms the same code");
    // The refactor really happened in the story: new home, old wording gone.
    assert.ok(out.includes("src/billing/charge.js"), "Act 3 moves the file");
    assert.ok(out.includes("(no matches"), "the old message no longer exists in the source");
    assert.ok(!out.includes("Demo FAILED"));
  },
);
