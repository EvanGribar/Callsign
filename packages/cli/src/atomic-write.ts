import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, lstatSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FileError, fsError, isFsError } from "./fs-error.js";
import { replaceFileSync, safeUnlinkSync } from "./platform.js";

/** Replace a single file on its own filesystem after the complete write succeeds. */
export function atomicWrite(path: string, text: string): void {
  try {
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (current && !current.isFile()) throw new FileError(`Cannot write ${path}: not a regular file`);
    const temp = join(dirname(path), ".callsign-" + randomUUID() + ".tmp");
    const fd = openSync(temp, "wx", current ? 0o600 : 0o666);
    try {
      try {
        writeFileSync(fd, text);
        if (current) fchmodSync(fd, current.mode & 0o777);
      } finally {
        closeSync(fd);
      }
      replaceFileSync(temp, path);
    } catch (error) {
      try {
        safeUnlinkSync(temp);
      } catch {
        // Preserve the original failure even if cleanup is blocked.
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof FileError) throw error;
    if (isFsError(error)) throw fsError("write", path, error);
    throw error;
  }
}
