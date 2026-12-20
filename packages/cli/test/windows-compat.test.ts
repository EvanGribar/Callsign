import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { atomicWrite } from "../src/atomic-write.js";
import { insideRootChecker, isInsideRoot } from "../src/boundary.js";
import { LANGUAGES } from "../src/languages/catalog.js";
import { lex } from "../src/languages/lexer.js";
import { normalizeWindowsPath } from "../src/platform.js";
import { scanSource } from "../src/scan.js";

const cleanupDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup in case a test left read-only files behind.
    }
  }
});

describe("CRLF backslash line continuations", () => {
  it("detects identical Python error sites for LF and CRLF files", () => {
    const lf = ['msg = "hello \\', 'world"', 'raise ValueError("boom")', ""].join("\n");
    const crlf = lf.replaceAll("\n", "\r\n");

    const pyLf = scanSource("app.py", lf);
    const pyCrlf = scanSource("app.py", crlf);

    expect(pyLf.sites).toHaveLength(1);
    expect(pyCrlf.sites).toHaveLength(pyLf.sites.length);
    expect(pyCrlf.sites[0]?.message).toBe(pyLf.sites[0]?.message);
  });

  it("handles CRLF continuations consistently across all cataloged languages with rule.escapes", () => {
    const escapeLangs = LANGUAGES.filter((lang) =>
      lang.strings.some((rule) => rule.escapes && !rule.multiline && !rule.char),
    );
    expect(escapeLangs.length).toBeGreaterThan(0);

    for (const lang of escapeLangs) {
      const rule = lang.strings.find((r) => r.escapes && !r.multiline && !r.char)!;
      const close = rule.close ?? rule.open;
      const comment = lang.line[0] ? `${lang.line[0]} after` : "";
      const lf = `x = ${rule.open}first \\\nsecond${close}\ny = 1 ${comment}\n`;
      const crlf = lf.replaceAll("\n", "\r\n");

      const lexLf = lex(lf, lang);
      const lexCrlf = lex(crlf, lang);

      expect(lexCrlf.strings.length, `${lang.id} string count`).toBe(lexLf.strings.length);
      expect(
        lexCrlf.comments.map((c) => c.value),
        `${lang.id} comments`,
      ).toEqual(lexLf.comments.map((c) => c.value));
      expect(lexCrlf.mask.replaceAll("\r\n", "\n"), `${lang.id} normalized mask`).toBe(lexLf.mask);
    }
  });

  it("does not treat an escaped backslash before CRLF as a line continuation", () => {
    const py = LANGUAGES.find((l) => l.id === "python")!;
    const lf = 's = "unterminated\\\\\nraise ValueError("ok")\n';
    const crlf = lf.replaceAll("\n", "\r\n");

    expect(lex(crlf, py).strings.length).toBe(lex(lf, py).strings.length);
    expect(scanSource("app.py", crlf).sites.length).toBe(scanSource("app.py", lf).sites.length);
  });
});

describe("spaced directory paths", () => {
  it("supports boundary checks and atomic writes in directories with spaces", () => {
    const root = tempDir("callsign spaced root-");
    const sub = join(root, "sub dir");
    mkdirSync(sub, { recursive: true });
    const file = join(sub, "error file.ts");

    expect(isInsideRoot(root, file)).toBe(true);
    expect(insideRootChecker(root)(file)).toBe(true);

    atomicWrite(file, 'throw new Error("spaced");\n');
    expect(readFileSync(file, "utf8")).toBe('throw new Error("spaced");\n');
  });

  it("normalizes both standard and extended-length Windows junction targets", () => {
    const standard = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\callsign-win-junction-Xk5etJ\\packages\\sub";
    const extended = `\\\\?\\${standard}`;
    expect(normalizeWindowsPath(standard)).toBe(standard);
    expect(normalizeWindowsPath(extended)).toBe(standard);
  });
});

describe.runIf(process.platform === "win32")("native Windows integration", () => {
  it("accepts NTFS directory junctions inside the project root and rejects junctions escaping it", () => {
    const root = tempDir("callsign-win-junction-");
    const outside = tempDir("callsign-win-outside-");
    const insideTarget = join(root, "packages", "sub");
    mkdirSync(insideTarget, { recursive: true });
    writeFileSync(join(insideTarget, "a.ts"), 'throw new Error("inside");\n');
    writeFileSync(join(outside, "secret.ts"), 'throw new Error("outside");\n');

    const insideLink = join(root, "sub-link");
    const outsideLink = join(root, "escape-link");
    symlinkSync(insideTarget, insideLink, "junction");
    symlinkSync(outside, outsideLink, "junction");

    // Node/libuv on Windows may return either a standard drive path or a \\?\ extended-length path for junctions.
    const rawTarget = readlinkSync(insideLink);
    expect(rawTarget).toMatch(/^(?:\\\\\?\\)?[A-Za-z]:\\/);
    expect(normalizeWindowsPath(rawTarget).replace(/[\\/]+$/, "")).toBe(insideTarget);

    const checker = insideRootChecker(root);
    const insideFile = join(insideLink, "a.ts");
    expect(isInsideRoot(root, insideFile)).toBe(true);
    expect(checker(insideFile)).toBe(true);
    expect(isInsideRoot(root, `\\\\?\\${insideFile}`)).toBe(true);
    expect(checker(`\\\\?\\${insideFile}`)).toBe(true);
    expect(isInsideRoot(`\\\\?\\${root}`, insideFile)).toBe(true);

    expect(isInsideRoot(root, join(outsideLink, "secret.ts"))).toBe(false);
    expect(checker(join(outsideLink, "secret.ts"))).toBe(false);
    expect(isInsideRoot(root, "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\a.ts")).toBe(false);
  });

  it("cleans up read-only staging files when atomicWrite fails against a read-only target", () => {
    const root = tempDir("callsign-win-ro-");
    const file = join(root, "readonly.ts");
    writeFileSync(file, "before");
    chmodSync(file, 0o444);

    try {
      expect(() => atomicWrite(file, "after")).toThrow();
      expect(readFileSync(file, "utf8")).toBe("before");
      expect(readdirSync(root)).toEqual(["readonly.ts"]);
    } finally {
      chmodSync(file, 0o600);
    }
  });
});
