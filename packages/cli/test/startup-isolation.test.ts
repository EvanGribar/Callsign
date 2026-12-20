import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(here, "..");
const repoRoot = resolve(cliRoot, "../..");
const distBin = resolve(cliRoot, "dist/bin.js");
const distIndex = resolve(cliRoot, "dist/index.js");
const nextjsExample = resolve(repoRoot, "examples/nextjs-app");

const LOADER_SOURCE = `
export async function load(url, context, nextLoad) {
  process.stderr.write("__CALLSIGN_LOADED__:" + url + "\\n");
  return nextLoad(url, context);
}
`;

const REGISTER_IMPORT = `data:text/javascript,${encodeURIComponent(
  `import { register } from "node:module"; register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(LOADER_SOURCE)}`)});`,
)}`;

function traceLoadedModules(args: string[], cwd = repoRoot): { status: number | null; urls: string[] } {
  const result = spawnSync(process.execPath, ["--import", REGISTER_IMPORT, ...args], {
    cwd,
    encoding: "utf8",
  });
  const urls = (result.stderr ?? "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("__CALLSIGN_LOADED__:"))
    .map((line) => line.slice("__CALLSIGN_LOADED__:".length));
  return { status: result.status, urls };
}

describe("CLI startup module isolation", () => {
  it("does not load parser, globber, ignore, or zod for --version", () => {
    const { status, urls } = traceLoadedModules([distBin, "--version"]);
    expect(status).toBe(0);
    expect(urls.length).toBeGreaterThan(0);
    for (const forbidden of ["@babel/parser", "tinyglobby", "/ignore/", "/zod/"]) {
      expect(
        urls.some((u) => u.includes(forbidden)),
        `unexpected load of ${forbidden}`,
      ).toBe(false);
    }
  });

  it("does not load parser, globber, ignore, or zod for --help", () => {
    const { status, urls } = traceLoadedModules([distBin, "--help"]);
    expect(status).toBe(0);
    expect(urls.length).toBeGreaterThan(0);
    for (const forbidden of ["@babel/parser", "tinyglobby", "/ignore/", "/zod/"]) {
      expect(
        urls.some((u) => u.includes(forbidden)),
        `unexpected load of ${forbidden}`,
      ).toBe(false);
    }
  });

  it("does not load parser, globber, ignore, or language scanners for `callsign list` in examples/nextjs-app", () => {
    const { status, urls } = traceLoadedModules([distBin, "list"], nextjsExample);
    expect(status).toBe(0);
    expect(urls.length).toBeGreaterThan(0);
    for (const forbidden of ["@babel/parser", "tinyglobby", "/ignore/", "/languages/", "/scan.js"]) {
      expect(
        urls.some((u) => u.includes(forbidden)),
        `unexpected load of ${forbidden}`,
      ).toBe(false);
    }
  });

  it("does not load commander or cli.js when importing @callsign/cli without calling run()", () => {
    const indexUrl = pathToFileURL(distIndex).href;
    const { status, urls } = traceLoadedModules([
      "--input-type=module",
      "-e",
      `const api = await import(${JSON.stringify(indexUrl)}); if (typeof api.run !== "function" || typeof api.VERSION !== "string" || typeof api.EXIT?.ok !== "number") process.exit(1);`,
    ]);
    expect(status).toBe(0);
    expect(urls.length).toBeGreaterThan(0);
    for (const forbidden of ["/commander/", "/dist/cli.js"]) {
      expect(
        urls.some((u) => u.includes(forbidden)),
        `unexpected load of ${forbidden}`,
      ).toBe(false);
    }
  });
});
