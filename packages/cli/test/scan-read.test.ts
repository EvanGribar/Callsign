import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { scanProject } from "../src/scan.js";

const mockRead = vi.hoisted(() => ({
  delays: new Map<string, number>(),
  failures: new Set<string>(),
  active: 0,
  max: 0,
  calls: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async readFile(path: Parameters<typeof actual.readFile>[0], options?: Parameters<typeof actual.readFile>[1]) {
      const name = String(path).replace(/\\/g, "/").split("/").pop()!;
      mockRead.calls.push(name);
      mockRead.active++;
      mockRead.max = Math.max(mockRead.max, mockRead.active);
      try {
        const delay = mockRead.delays.get(name) ?? 0;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        if (mockRead.failures.has(name)) throw new Error(`simulated failure for ${name}`);
        return await actual.readFile(path, options as never);
      } finally {
        mockRead.active--;
      }
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  mockRead.delays.clear();
  mockRead.failures.clear();
  mockRead.active = 0;
  mockRead.max = 0;
  mockRead.calls.length = 0;
});

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "callsign-scan-read-"));
  dirs.push(root);
  writeFileSync(
    join(root, "callsign.config.json"),
    JSON.stringify({ namespace: "APP", include: ["src/**/*.ts"], gitignore: false }),
  );
  mkdirSync(join(root, "src"), { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(root, "src", file), content);
  return root;
}

function throwFile(name: string): string {
  return `export function ${name}() {\n  throw new Error("${name}");\n}\n`;
}

describe("scanProject: concurrent reads", () => {
  it("bounds concurrency and preserves file order when reads finish out of order or fail", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) {
      const name = `f${String(i).padStart(3, "0")}.ts`;
      files[name] = throwFile(`f${String(i).padStart(3, "0")}`);
    }
    const root = project(files);
    for (const name of ["f002.ts", "f019.ts", "f035.ts"]) mockRead.failures.add(name);
    mockRead.delays.set("f002.ts", 30);
    mockRead.delays.set("f035.ts", 25);
    mockRead.delays.set("f019.ts", 10);
    mockRead.delays.set("f039.ts", 20);

    const result = await scanProject(loadConfig(root));

    expect(result.problems).toEqual([
      { file: "src/f002.ts", message: "Unreadable file: simulated failure for f002.ts" },
      { file: "src/f019.ts", message: "Unreadable file: simulated failure for f019.ts" },
      { file: "src/f035.ts", message: "Unreadable file: simulated failure for f035.ts" },
    ]);
    expect(result.files.map((f) => f.file)).toEqual(
      Object.keys(files)
        .filter((f) => !["f002.ts", "f019.ts", "f035.ts"].includes(f))
        .map((f) => `src/${f}`),
    );
    expect(mockRead.calls).toHaveLength(40);
    expect(mockRead.max).toBeGreaterThan(1);
    expect(mockRead.max).toBeLessThanOrEqual(16);
  });

  it("reports every unreadable file when all reads fail", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i++) {
      const name = `all${String(i).padStart(2, "0")}.ts`;
      files[name] = throwFile(`all${String(i).padStart(2, "0")}`);
      mockRead.failures.add(name);
    }
    const root = project(files);
    const result = await scanProject(loadConfig(root));
    expect(result.files).toEqual([]);
    expect(result.problems.map((p) => p.file)).toEqual(Object.keys(files).map((f) => `src/${f}`));
  });
});
