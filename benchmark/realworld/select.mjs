// Prints the seeded screening order per category. The pilot takes the FIRST candidate in each
// category that passes screening (regression test fails on the parent, passes on the fix, runs in
// under 3 minutes, and the linked issue/PR describes a failure that surfaces as an error: a thrown
// error, a rejected promise, a non-2xx response or a logged failure). Skips are recorded with reasons.
import { readFileSync } from "node:fs";
const { categories, seed } = JSON.parse(readFileSync(new URL("./candidates.json", import.meta.url), "utf8"));
function mulberry32(a) { return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rand = mulberry32(seed);
for (const [name, list] of Object.entries(categories)) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  console.log(name.padEnd(18), out.join(" "));
}
