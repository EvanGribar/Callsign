// Run the built CLI in a child process and report wall time and peak memory.
// Peak memory comes from a preloaded script that reads process.resourceUsage().maxRSS when the
// CLI exits, so no external tool (like /usr/bin/time) is needed and it works on every OS.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const CLI = join(here, "..", "..", "..", "packages", "cli", "dist", "bin.js");

const preloadDir = mkdtempSync(join(tmpdir(), "callsign-scale-preload-"));
const preload = join(preloadDir, "rss.mjs");
writeFileSync(
  preload,
  `import { writeFileSync } from "node:fs";
process.on("exit", () => writeFileSync(process.env.CALLSIGN_SCALE_RSS, String(process.resourceUsage().maxRSS)));
`,
);
process.on("exit", () => rmSync(preloadDir, { recursive: true, force: true, maxRetries: 8 }));

/** Run `callsign <args>` in `cwd`. Returns { ms, rssMb, code, stdout }. */
export function runCli(cwd, args) {
  const rssFile = join(preloadDir, `rss-${process.hrtime.bigint()}.txt`);
  const t0 = process.hrtime.bigint();
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, CLI, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 30,
    env: { ...process.env, CALLSIGN_SCALE_RSS: rssFile, NO_COLOR: "1" },
  });
  if (r.error) throw r.error;
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  let rssMb = null;
  try {
    rssMb = Number(readFileSync(rssFile, "utf8")) / 1024;
  } catch {}
  return { ms, rssMb, code: r.status, stdout: r.stdout, stderr: r.stderr };
}

export const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
