// Validates that every JS source map inside a release tarball (.tgz) is self-contained:
// each entry in `sources` must either carry a non-empty `sourcesContent` string or resolve
// to a file archived inside the same tarball. Implemented in pure Node.js (gunzip + tar
// header parsing) so it works identically on Linux, macOS, and Windows.
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { gunzipSync } from "node:zlib";

function readCString(buf, start, end) {
  let i = start;
  while (i < end && buf[i] !== 0) i++;
  return buf.subarray(start, i).toString("utf8");
}

function readTarSize(header) {
  if ((header[124] & 0x80) !== 0) {
    let size = 0;
    for (let i = 125; i < 136; i++) size = size * 256 + header[i];
    return size;
  }
  const raw = readCString(header, 124, 136).trim();
  return raw ? parseInt(raw, 8) : 0;
}

function parsePaxHeader(buf) {
  const attrs = {};
  let offset = 0;
  while (offset < buf.length) {
    const space = buf.indexOf(0x20, offset);
    if (space === -1) break;
    const len = parseInt(buf.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0 || offset + len > buf.length) break;
    const record = buf.subarray(space + 1, offset + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq !== -1) attrs[record.slice(0, eq)] = record.slice(eq + 1);
    offset += len;
  }
  return attrs;
}

function normalizeArchivePath(rawPath) {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
  return posix.normalize(cleaned);
}

/**
 * Extracts regular file entries from a gzipped tar buffer into a Map<normalizedPath, Buffer>.
 * Supports USTAR prefix, PAX extended headers (`x`), and GNU long names (`L`).
 */
export function readTarGzEntries(tgzBuffer) {
  const tar = gunzipSync(tgzBuffer);
  const files = new Map();
  let offset = 0;
  let pax = null;
  let gnuLongName = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const typeflag = String.fromCharCode(header[156]);
    const headerSize = readTarSize(header);
    const size = pax?.size !== undefined ? Number(pax.size) : headerSize;
    if (!Number.isFinite(size) || size < 0 || offset + size > tar.length) {
      throw new Error(`Invalid tar entry size (${size}) at offset ${offset - 512}`);
    }
    const body = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeflag === "x") {
      pax = parsePaxHeader(body);
      continue;
    }
    if (typeflag === "g") {
      continue;
    }
    if (typeflag === "L") {
      gnuLongName = body.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const name = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 500);
    const fullName = pax?.path ?? gnuLongName ?? (prefix ? `${prefix}/${name}` : name);
    pax = null;
    gnuLongName = null;

    if (typeflag === "0" || typeflag === "\0") {
      const normalized = normalizeArchivePath(fullName);
      if (normalized && normalized !== ".") files.set(normalized, body);
    }
  }

  return files;
}

function resolveArchivedSource(mapPath, sourceRoot, source) {
  if (typeof source !== "string" || source.length === 0) return null;
  const combined = sourceRoot ? `${sourceRoot.replace(/\/+$/, "")}/${source.replace(/^\/+/, "")}` : source;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(combined)) return null;
  if (combined.startsWith("/")) return normalizeArchivePath(combined);
  const resolved = posix.normalize(posix.join(posix.dirname(mapPath), combined));
  if (resolved === ".." || resolved.startsWith("../")) return null;
  return resolved;
}

/**
 * Validates that every `.js.map` (and `.cjs.map` / `.mjs.map`) entry in a gzipped tar buffer
 * has either a non-empty `sourcesContent` string or an archived target file for every entry
 * in `sources`. Throws an Error describing all offending source maps on failure.
 */
export function validateTarballSourceMapsBuffer(tgzBuffer, label = "<tarball>") {
  const entries = readTarGzEntries(tgzBuffer);
  const problems = [];

  for (const [entryPath, content] of entries) {
    if (!/\.[cm]?js\.map$/.test(entryPath)) continue;

    let map;
    try {
      map = JSON.parse(content.toString("utf8"));
    } catch (err) {
      problems.push(`${entryPath}: invalid JSON (${err.message})`);
      continue;
    }

    if (!map || typeof map !== "object" || !Array.isArray(map.sources)) {
      problems.push(`${entryPath}: missing "sources" array`);
      continue;
    }

    const sourcesContent = Array.isArray(map.sourcesContent) ? map.sourcesContent : [];
    const sourceRoot = typeof map.sourceRoot === "string" ? map.sourceRoot : "";

    for (let i = 0; i < map.sources.length; i++) {
      const source = map.sources[i];
      const embedded = sourcesContent[i];
      if (typeof embedded === "string" && embedded.length > 0) continue;

      const resolved = resolveArchivedSource(entryPath, sourceRoot, source);
      if (resolved && entries.has(resolved)) continue;

      problems.push(
        `${entryPath}: source ${JSON.stringify(source)} lacks non-empty sourcesContent and is not present in the archive`,
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Dangling source maps in ${label} (${problems.length} issue${problems.length === 1 ? "" : "s"}):\n${problems.map((p) => `  - ${p}`).join("\n")}`,
    );
  }
}

/** Validates every JS source map inside the `.tgz` file at `tgzPath`. */
export function validateTarballSourceMaps(tgzPath) {
  validateTarballSourceMapsBuffer(readFileSync(tgzPath), tgzPath);
}
