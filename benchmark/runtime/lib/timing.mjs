// Minimal, dependency-free micro-benchmark harness.
//
// Each scenario is a function `(n) => void` that performs its operation n times. Scenarios are
// run in rounds; the harness calibrates n so a round takes about `targetMs`, then reports the
// median of `rounds` rounds. Paired scenarios (baseline vs Callsign) are interleaved round by
// round, so slow drift (thermal throttling, a noisy neighbour) hits both sides equally.

const hr = () => Number(process.hrtime.bigint());

export async function calibrate(fn, targetMs) {
  let n = 64;
  for (;;) {
    const t0 = hr();
    await fn(n);
    const ms = (hr() - t0) / 1e6;
    if (ms >= targetMs / 4 || n >= 1 << 28) return Math.max(1, Math.round(n * (targetMs / Math.max(ms, 0.01))));
    n *= 4;
  }
}

export function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Measure scenarios `{ name, fn }[]` interleaved. Returns `{ name, nsPerOp, minNsPerOp, p25, p75 }[]`
 * in the same order (ns per operation, median across rounds).
 */
export async function measure(scenarios, { rounds = 15, targetMs = 25, warmupRounds = 3 } = {}) {
  const counts = [];
  for (const s of scenarios) counts.push(await calibrate(s.fn, targetMs));
  for (let w = 0; w < warmupRounds; w++) for (const [i, s] of scenarios.entries()) await s.fn(counts[i]);
  const samples = scenarios.map(() => []);
  for (let r = 0; r < rounds; r++) {
    for (const [i, s] of scenarios.entries()) {
      const t0 = hr();
      await s.fn(counts[i]);
      samples[i].push((hr() - t0) / counts[i]);
    }
  }
  return scenarios.map((s, i) => {
    const sorted = [...samples[i]].sort((a, b) => a - b);
    return {
      name: s.name,
      iterations: counts[i],
      samples: samples[i],
      nsPerOp: median(sorted),
      minNsPerOp: sorted[0],
      p25: sorted[Math.floor((sorted.length - 1) * 0.25)],
      p75: sorted[Math.ceil((sorted.length - 1) * 0.75)],
    };
  });
}
