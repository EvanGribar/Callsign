import { chmodSync, renameSync, unlinkSync } from "node:fs";

const RETRYABLE_WINDOWS_FS_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 10;

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function defaultSleep(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Normalizes Windows extended-length filesystem paths returned by `readlinkSync`
 * (for example NTFS directory junctions) into standard Win32 paths:
 * - `\\?\UNC\server\share\...` -> `\\server\share\...`
 * - `\\?\C:\...` -> `C:\...`
 *
 * Device and volume GUID paths (`\\?\Volume{...}\`, `\\?\GLOBALROOT\...`, `\\.\...`)
 * are preserved unchanged so callers can detect and reject them.
 */
export function normalizeWindowsPath(p: string): string {
  if (/^\\\\\?\\UNC\\(?=[^\\]+\\[^\\]+)/i.test(p)) {
    return `\\\\${p.slice(8)}`;
  }
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(p)) {
    return p.slice(4);
  }
  return p;
}

/**
 * True when `p` is a Windows device or volume GUID path (such as `\\?\Volume{...}\`,
 * `\\?\GLOBALROOT\...`, or `\\.\PhysicalDrive0`) after normalizing standard extended-length
 * drive and UNC prefixes.
 */
export function isWindowsDevicePath(p: string): boolean {
  const normalized = normalizeWindowsPath(p);
  return /^(?:\\\\|\/\/)[?.][\\/]/.test(normalized);
}

export interface ReplaceFileOptions {
  platform?: NodeJS.Platform;
  maxAttempts?: number;
  baseDelayMs?: number;
  renameSync?: typeof renameSync;
  sleep?: (ms: number) => void;
}

/**
 * Replaces `targetPath` with `tempPath`, retrying transient Windows file-lock
 * errors (`EPERM`, `EBUSY`, `EACCES`) with bounded exponential backoff.
 */
export function replaceFileSync(tempPath: string, targetPath: string, options: ReplaceFileOptions = {}): void {
  const platform = options.platform ?? process.platform;
  const maxAttempts = platform === "win32" ? Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS) : 1;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const doRename = options.renameSync ?? renameSync;
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt++) {
    try {
      doRename(tempPath, targetPath);
      return;
    } catch (error) {
      const code = errCode(error);
      if (attempt >= maxAttempts || !code || !RETRYABLE_WINDOWS_FS_ERRORS.has(code)) {
        throw error;
      }
      sleep(baseDelayMs * (1 << (attempt - 1)));
    }
  }
}

export interface SafeUnlinkOptions {
  platform?: NodeJS.Platform;
  maxAttempts?: number;
  baseDelayMs?: number;
  chmodSync?: typeof chmodSync;
  unlinkSync?: typeof unlinkSync;
  sleep?: (ms: number) => void;
}

/**
 * Removes a temporary file, clearing read-only permissions before/on retry so
 * Windows does not orphan read-only staging files when `unlinkSync` fails with
 * `EPERM` or `EACCES`. Ignores `ENOENT`.
 */
export function safeUnlinkSync(filePath: string, options: SafeUnlinkOptions = {}): void {
  const platform = options.platform ?? process.platform;
  const maxAttempts = platform === "win32" ? Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS) : 2;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const doChmod = options.chmodSync ?? chmodSync;
  const doUnlink = options.unlinkSync ?? unlinkSync;
  const sleep = options.sleep ?? defaultSleep;

  const clearReadOnly = () => {
    try {
      doChmod(filePath, 0o600);
    } catch {
      // Best-effort: continue to unlink even if chmod is unsupported or denied.
    }
  };

  if (platform === "win32") {
    clearReadOnly();
  }

  for (let attempt = 1; ; attempt++) {
    try {
      doUnlink(filePath);
      return;
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") return;
      if (code === "EPERM" || code === "EACCES") {
        clearReadOnly();
      }
      if (attempt >= maxAttempts || !code || !RETRYABLE_WINDOWS_FS_ERRORS.has(code)) {
        throw error;
      }
      if (platform === "win32") {
        sleep(baseDelayMs * (1 << (attempt - 1)));
      }
    }
  }
}
