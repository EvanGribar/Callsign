/** A filesystem read, write or access failure with a clean, user-facing message. */
export class FileError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly path?: string,
  ) {
    super(message);
    this.name = "FileError";
  }
}

const FS_MESSAGES: Record<string, string> = {
  EACCES: "permission denied",
  EPERM: "operation not permitted",
  EISDIR: "is a directory",
  ENOTDIR: "not a directory",
  ENOENT: "no such file or directory",
  EROFS: "read-only file system",
  ENOSPC: "no space left on device",
  ELOOP: "too many symbolic links",
  ENAMETOOLONG: "file name too long",
  EBUSY: "resource busy",
  EIO: "input/output error",
};

/** A short, human-readable reason for a filesystem error. */
export function describeFsError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && Object.prototype.hasOwnProperty.call(FS_MESSAGES, code)) return FS_MESSAGES[code]!;
  return err instanceof Error ? err.message : String(err);
}

/** True for a Node.js filesystem error with a known code. */
export function isFsError(err: unknown): err is NodeJS.ErrnoException {
  if (err instanceof FileError) return false;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(FS_MESSAGES, code);
}

/** Wrap a filesystem error in a clean FileError naming the action and path. */
export function fsError(action: "read" | "write" | "access" | "list", path: string, err: unknown): FileError {
  return new FileError(`Cannot ${action} ${path}: ${describeFsError(err)}`, (err as NodeJS.ErrnoException | undefined)?.code, path);
}
