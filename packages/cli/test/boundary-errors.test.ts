import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  lstatSync: vi.fn(),
  readlinkSync: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (...args: unknown[]) => mocks.lstatSync(...args),
    readlinkSync: (...args: unknown[]) => mocks.readlinkSync(...args),
  };
});

import { isInsideRoot, isSymlink } from "../src/boundary.js";

function fsError(code: string): NodeJS.ErrnoException {
  const err = new Error(`mock fs error: ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("boundary fs error handling (#153)", () => {
  beforeEach(() => {
    mocks.lstatSync.mockReset();
    mocks.readlinkSync.mockReset();
  });

  it.each(["ENOENT", "ENOTDIR"])("isSymlink returns false for %s", (code) => {
    mocks.lstatSync.mockImplementation(() => {
      throw fsError(code);
    });
    expect(isSymlink("/some/path")).toBe(false);
  });

  it.each(["EACCES", "EIO", "ELOOP"])("isSymlink rethrows %s", (code) => {
    mocks.lstatSync.mockImplementation(() => {
      throw fsError(code);
    });
    expect(() => isSymlink("/some/path")).toThrow(`mock fs error: ${code}`);
  });

  it.each(["ENOENT", "ENOTDIR", "EINVAL", "ELOOP"])(
    "isInsideRoot fails closed when readlinkSync throws %s",
    (code) => {
      const root = join(process.cwd(), "mock-root");
      const target = join(root, "link");
      mocks.lstatSync.mockImplementation((p: string) => ({
        isSymbolicLink: () => p === target,
      }));
      mocks.readlinkSync.mockImplementation(() => {
        throw fsError(code);
      });
      expect(isInsideRoot(root, target)).toBe(false);
    },
  );

  it.each(["EACCES", "EIO"])(
    "isInsideRoot rethrows unexpected readlinkSync error %s",
    (code) => {
      const root = join(process.cwd(), "mock-root");
      const target = join(root, "link");
      mocks.lstatSync.mockImplementation((p: string) => ({
        isSymbolicLink: () => p === target,
      }));
      mocks.readlinkSync.mockImplementation(() => {
        throw fsError(code);
      });
      expect(() => isInsideRoot(root, target)).toThrow(`mock fs error: ${code}`);
    },
  );
});
