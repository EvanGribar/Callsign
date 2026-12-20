import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isWindowsDevicePath, normalizeWindowsPath, replaceFileSync, safeUnlinkSync } from "../src/platform.js";

function errno(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("normalizeWindowsPath", () => {
  it("strips \\\\?\\ prefix from drive paths", () => {
    expect(normalizeWindowsPath("\\\\?\\C:\\proj\\sub")).toBe("C:\\proj\\sub");
    expect(normalizeWindowsPath("\\\\?\\d:\\")).toBe("d:\\");
    expect(normalizeWindowsPath("\\\\?\\C:/proj/sub")).toBe("C:/proj/sub");
  });

  it("converts \\\\?\\UNC\\ paths to standard UNC paths", () => {
    expect(normalizeWindowsPath("\\\\?\\UNC\\server\\share\\sub")).toBe("\\\\server\\share\\sub");
    expect(normalizeWindowsPath("\\\\?\\unc\\server\\share")).toBe("\\\\server\\share");
  });

  it("preserves device, volume GUID, and non-extended paths unchanged", () => {
    expect(normalizeWindowsPath("\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\sub")).toBe(
      "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\sub",
    );
    expect(normalizeWindowsPath("\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\proj")).toBe(
      "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\proj",
    );
    expect(normalizeWindowsPath("\\\\.\\PhysicalDrive0")).toBe("\\\\.\\PhysicalDrive0");
    expect(normalizeWindowsPath("\\\\?\\C:")).toBe("\\\\?\\C:");
    expect(normalizeWindowsPath("C:\\proj\\sub")).toBe("C:\\proj\\sub");
    expect(normalizeWindowsPath("/tmp/proj/sub")).toBe("/tmp/proj/sub");
    expect(normalizeWindowsPath("sub\\dir")).toBe("sub\\dir");
  });
});

describe("isWindowsDevicePath", () => {
  it("rejects Windows volume GUID and device paths", () => {
    expect(isWindowsDevicePath("\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\sub")).toBe(true);
    expect(isWindowsDevicePath("\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\proj")).toBe(true);
    expect(isWindowsDevicePath("\\\\.\\PhysicalDrive0")).toBe(true);
    expect(isWindowsDevicePath("\\\\?\\C:")).toBe(true);
    expect(isWindowsDevicePath("//?/Volume{1234}/sub")).toBe(true);
  });

  it("accepts normalized extended-length drive and UNC paths and normal paths", () => {
    expect(isWindowsDevicePath("\\\\?\\C:\\proj\\sub")).toBe(false);
    expect(isWindowsDevicePath("\\\\?\\UNC\\server\\share\\sub")).toBe(false);
    expect(isWindowsDevicePath("C:\\proj\\sub")).toBe(false);
    expect(isWindowsDevicePath("\\\\server\\share\\sub")).toBe(false);
    expect(isWindowsDevicePath("/tmp/proj/sub")).toBe(false);
  });
});

describe("replaceFileSync", () => {
  it("retries transient EPERM, EBUSY, and EACCES errors on win32 with bounded backoff", () => {
    const delays: number[] = [];
    const doRename = vi
      .fn()
      .mockImplementationOnce(() => {
        throw errno("EPERM");
      })
      .mockImplementationOnce(() => {
        throw errno("EBUSY");
      })
      .mockImplementationOnce(() => {
        throw errno("EACCES");
      })
      .mockImplementationOnce(() => undefined);

    replaceFileSync("a.tmp", "a.ts", {
      platform: "win32",
      maxAttempts: 5,
      baseDelayMs: 5,
      renameSync: doRename as unknown as typeof import("node:fs").renameSync,
      sleep: (ms) => delays.push(ms),
    });

    expect(doRename).toHaveBeenCalledTimes(4);
    expect(delays).toEqual([5, 10, 20]);
  });

  it("throws once bounded retry attempts are exhausted on win32", () => {
    const doRename = vi.fn(() => {
      throw errno("EBUSY", "file locked");
    });

    expect(() =>
      replaceFileSync("a.tmp", "a.ts", {
        platform: "win32",
        maxAttempts: 3,
        baseDelayMs: 1,
        renameSync: doRename as unknown as typeof import("node:fs").renameSync,
        sleep: () => {},
      }),
    ).toThrow("file locked");

    expect(doRename).toHaveBeenCalledTimes(3);
  });

  it("does not retry non-retryable errors on win32 or any errors on POSIX", () => {
    const enoentRename = vi.fn(() => {
      throw errno("ENOENT", "missing");
    });
    expect(() =>
      replaceFileSync("a.tmp", "a.ts", {
        platform: "win32",
        maxAttempts: 5,
        renameSync: enoentRename as unknown as typeof import("node:fs").renameSync,
        sleep: () => {},
      }),
    ).toThrow("missing");
    expect(enoentRename).toHaveBeenCalledTimes(1);

    const posixRename = vi.fn(() => {
      throw errno("EPERM", "denied");
    });
    expect(() =>
      replaceFileSync("a.tmp", "a.ts", {
        platform: "linux",
        maxAttempts: 5,
        renameSync: posixRename as unknown as typeof import("node:fs").renameSync,
        sleep: () => {},
      }),
    ).toThrow("denied");
    expect(posixRename).toHaveBeenCalledTimes(1);
  });
});

describe("safeUnlinkSync", () => {
  it("clears read-only permissions before unlinkSync and retries transient win32 errors", () => {
    const calls: string[] = [];
    const doChmod = vi.fn(() => {
      calls.push("chmod");
    });
    let attempts = 0;
    const doUnlink = vi.fn(() => {
      calls.push("unlink");
      attempts++;
      if (attempts === 1) throw errno("EPERM");
    });

    safeUnlinkSync("readonly.tmp", {
      platform: "win32",
      maxAttempts: 3,
      chmodSync: doChmod as unknown as typeof import("node:fs").chmodSync,
      unlinkSync: doUnlink as unknown as typeof import("node:fs").unlinkSync,
      sleep: () => {},
    });

    expect(doChmod).toHaveBeenCalledWith("readonly.tmp", 0o600);
    expect(doUnlink).toHaveBeenCalledTimes(2);
    expect(calls[0]).toBe("chmod");
  });

  it("ignores ENOENT and removes real read-only temp files", () => {
    const doUnlink = vi.fn(() => {
      throw errno("ENOENT");
    });
    expect(() =>
      safeUnlinkSync("gone.tmp", {
        platform: "win32",
        chmodSync: vi.fn() as unknown as typeof import("node:fs").chmodSync,
        unlinkSync: doUnlink as unknown as typeof import("node:fs").unlinkSync,
        sleep: () => {},
      }),
    ).not.toThrow();

    const dir = mkdtempSync(join(tmpdir(), "callsign-unlink-"));
    try {
      const temp = join(dir, "readonly.tmp");
      writeFileSync(temp, "data");
      chmodSync(temp, 0o444);
      safeUnlinkSync(temp);
      expect(existsSync(temp)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
