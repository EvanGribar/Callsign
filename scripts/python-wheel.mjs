// Builds a deterministic pure-Python PEP 427 wheel for `callsign-runtime` without requiring
// Python's `build` or `wheel` packages on the release runner.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

const DOS_TIME = 0x0000;
const DOS_DATE = 0x5021; // 2020-01-01 00:00:00 UTC

const lf = (text) => text.replace(/\r\n/g, "\n");

/** Expected filename of the pure-Python wheel for `version`. */
export function wheelFilename(version) {
  return `callsign_runtime-${version}-py3-none-any.whl`;
}

/** Read the declared version from `runtimes/python/pyproject.toml`. */
export function readPythonVersion(repoRoot) {
  const pyproject = readFileSync(join(repoRoot, "runtimes/python/pyproject.toml"), "utf8");
  const m = /^version\s*=\s*"([^"]+)"/m.exec(pyproject);
  if (!m) throw new Error("runtimes/python/pyproject.toml has no version");
  return m[1];
}

/** Build the wheel bytes from `runtimes/python` in `repoRoot`. */
export function buildPythonWheel(repoRoot, version) {
  const pyRoot = join(repoRoot, "runtimes/python");
  const declared = readPythonVersion(repoRoot);
  if (declared !== version) {
    throw new Error(`runtimes/python/pyproject.toml version (${declared}) does not match ${version}`);
  }
  const initSrc = lf(readFileSync(join(pyRoot, "src/callsign/__init__.py"), "utf8"));
  const initVer = /^__version__\s*=\s*"([^"]+)"/m.exec(initSrc)?.[1];
  if (initVer !== version) {
    throw new Error(`runtimes/python/src/callsign/__init__.py __version__ (${initVer}) does not match ${version}`);
  }

  const readme = lf(readFileSync(join(pyRoot, "README.md"), "utf8"));
  const license = lf(readFileSync(join(repoRoot, "LICENSE"), "utf8"));
  const distInfo = `callsign_runtime-${version}.dist-info`;
  const metadata = [
    "Metadata-Version: 2.1",
    "Name: callsign-runtime",
    `Version: ${version}`,
    "Summary: Callsign runtime for Python: carry persistent error codes on exceptions.",
    "Home-page: https://github.com/EvanGribar/Callsign",
    "Author: Evan Gribar",
    "License: MIT",
    "Keywords: errors,error-codes,exceptions,observability",
    "Requires-Python: >=3.8",
    "Description-Content-Type: text/markdown",
    "",
    readme,
  ].join("\n");
  const wheelMeta = [
    "Wheel-Version: 1.0",
    "Generator: callsign-pack",
    "Root-Is-Purelib: true",
    "Tag: py3-none-any",
    "",
  ].join("\n");

  const payload = new Map([
    ["callsign/__init__.py", Buffer.from(initSrc, "utf8")],
    ["callsign/py.typed", readFileSync(join(pyRoot, "src/callsign/py.typed"))],
    [`${distInfo}/LICENSE`, Buffer.from(license, "utf8")],
    [`${distInfo}/METADATA`, Buffer.from(metadata, "utf8")],
    [`${distInfo}/WHEEL`, Buffer.from(wheelMeta, "utf8")],
  ]);
  const recordLines = [...payload.keys()]
    .sort()
    .map((name) => {
      const data = payload.get(name);
      const digest = createHash("sha256").update(data).digest("base64url");
      return `${name},sha256=${digest},${data.length}`;
    });
  recordLines.push(`${distInfo}/RECORD,,`);
  payload.set(`${distInfo}/RECORD`, Buffer.from(recordLines.join("\n") + "\n", "utf8"));

  return buildZip([...payload.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Deterministic ZIP archive writer (UTF-8 paths, fixed timestamp, deflate when smaller). */
export function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data) >>> 0;
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const compressed = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix creator, 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, compressed);
    centrals.push(central);
    offset += local.length + compressed.length;
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, cd, eocd]);
}
