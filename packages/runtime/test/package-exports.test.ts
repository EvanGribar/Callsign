import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface Condition {
  types?: string;
  default?: string;
}
interface Pkg {
  exports: Record<string, { import: Condition; require: Condition; default?: Condition }>;
  typesVersions?: Record<string, Record<string, string[]>>;
  main: string;
  types: string;
}

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as Pkg;
const subpaths = Object.keys(pkg.exports).filter((key) => key !== ".");

describe("@callsign-dev/runtime package.json export map", () => {
  it("has the next/client entry for readErrorReport", () => {
    expect(Object.keys(pkg.exports)).toContain("./next/client");
  });

  it("gives every entry point a default condition for resolvers that match neither import nor require", () => {
    for (const [key, target] of Object.entries(pkg.exports)) {
      expect(target.default, key).toEqual({ types: target.import.types, default: target.import.default });
    }
  });

  it("maps every subpath in typesVersions, so moduleResolution: node can find its types", () => {
    const map = pkg.typesVersions?.["*"];
    expect(map).toBeDefined();
    expect(Object.keys(map!).sort()).toEqual(subpaths.map((key) => key.slice(2)).sort());
    for (const key of subpaths) {
      expect(map![key.slice(2)], key).toEqual([pkg.exports[key]!.import.types!.slice(2)]);
    }
  });
});
