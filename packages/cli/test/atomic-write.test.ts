import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { atomicWrite } from "../src/atomic-write.js";

const rename = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: rename.mockImplementation(fs.renameSync) };
});

it("keeps original bytes and removes staging files on rename failure", () => {
  const root = mkdtempSync(join(tmpdir(), "callsign-write-"));
  try {
    const path = join(root, "source.ts");
    writeFileSync(path, "before", { mode: 0o750 });
    const mode = statSync(path).mode;
    rename.mockImplementationOnce(() => {
      throw new Error("rename blocked");
    });
    expect(() => atomicWrite(path, "after")).toThrow("rename blocked");
    expect(readFileSync(path, "utf8")).toBe("before");
    expect(readdirSync(root)).toEqual(["source.ts"]);
    atomicWrite(path, "after");
    expect(readFileSync(path, "utf8")).toBe("after");
    expect(statSync(path).mode).toBe(mode);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
