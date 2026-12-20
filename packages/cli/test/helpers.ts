import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli.js";

export interface Fixture {
  root: string;
  write(file: string, content: string): void;
  read(file: string): string;
  move(from: string, to: string): void;
  remove(file: string): void;
  cli(...args: string[]): Promise<{ code: number; out: string; err: string; json: any }>;
  cleanup(): void;
}

export function fixture(
  files: Record<string, string> = {},
  config: object | null = { namespace: "APP", include: ["src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"] },
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "callsign-test-"));
  const f: Fixture = {
    root,
    write(file, content) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    },
    read: (file) => readFileSync(join(root, file), "utf8"),
    move(from, to) {
      mkdirSync(dirname(join(root, to)), { recursive: true });
      renameSync(join(root, from), join(root, to));
    },
    remove: (file) => rmSync(join(root, file)),
    async cli(...args) {
      let out = "";
      let err = "";
      const code = await run(["--cwd", root, ...args], {
        out: (t) => (out += t.endsWith("\n") ? t : `${t}\n`),
        err: (t) => (err += t.endsWith("\n") ? t : `${t}\n`),
      });
      let json: any = undefined;
      if (args.includes("--json")) json = JSON.parse(out);
      return { code, out, err, json };
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
  if (config) f.write("callsign.config.json", JSON.stringify(config));
  for (const [file, content] of Object.entries(files)) f.write(file, content);
  return f;
}

export function codesIn(text: string): string[] {
  return [...text.matchAll(/"(APP-[0-9A-F]{8})"/g)].map((m) => m[1]!);
}
