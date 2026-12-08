// Preloaded (node --import) into every Callsign CLI process the maintenance benchmark starts.
//
// Callsign mints codes from crypto.randomBytes. To make the benchmark reproducible, this replaces
// randomBytes with a PRNG seeded from CALLSIGN_BENCH_SEED, so the same scenario always produces
// the same codes. It changes nothing else about the CLI. Never use this outside the benchmark.
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

const label = process.env.CALLSIGN_BENCH_SEED;
if (label) {
  // FNV-1a over the label gives a 64-bit start state; a 64-bit LCG produces the bytes.
  let state = 0xcbf29ce484222325n;
  for (const ch of Buffer.from(label, "utf8")) {
    state ^= BigInt(ch);
    state = (state * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  crypto.randomBytes = (size) => {
    const out = Buffer.alloc(size);
    for (let i = 0; i < size; i++) {
      state = (state * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
      out[i] = Number(state >> 56n);
    }
    return out;
  };
  syncBuiltinESMExports();
}
