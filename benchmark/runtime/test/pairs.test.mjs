import assert from "node:assert/strict";
import test from "node:test";
import { pairedResults } from "../run.mjs";

test("pairs variants with the preceding baseline and preserves negative deltas", () => {
  const row = (name, role, samples) => ({ name, role, samples, nsPerOp: 1 });
  const pairs = pairedResults([
    row("throw", "baseline", [10, 3, 5]),
    row("core", "callsign", [9, 2, 9]),
    row("next", "callsign", [12, 4, 6]),
    row("plain", "baseline", [3, 3, 3]),
    row("helper", undefined, [1, 1, 1]),
    row("response", "callsign", [3, 3, 4]),
  ]);
  assert.deepEqual(pairs.map(p => [p.baseline, p.extraNs, p.negativeRounds]),
    [["throw", -1, 2], ["throw", 1, 0], ["plain", 0, 0]]);
});
