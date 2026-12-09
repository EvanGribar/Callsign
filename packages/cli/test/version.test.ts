import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/cli.js";
import { fixture } from "./helpers.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

describe("version reporting", () => {
  it("VERSION is read from the package metadata, never hard-coded", () => {
    expect(VERSION).toBe(pkg.version);
  });

  it("`callsign --version` prints exactly the package version", async () => {
    const f = fixture({});
    try {
      const r = await f.cli("--version");
      expect(r.out.trim()).toBe(pkg.version);
    } finally {
      f.cleanup();
    }
  });

  it("`doctor --json` reports the same version", async () => {
    const f = fixture({ "src/a.ts": 'export const a = () => { throw new Error("x"); };\n' });
    try {
      expect((await f.cli("doctor", "--json")).json.version).toBe(pkg.version);
    } finally {
      f.cleanup();
    }
  });
});
