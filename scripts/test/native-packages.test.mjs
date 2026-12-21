import assert from "node:assert/strict";
import { gunzipSync, inflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { buildGem, buildPhpZip, buildPom, nativeFilenames } from "../native-packages.mjs";

const root = resolve(import.meta.dirname, "../..");
const escapeRe = (text) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

/** Read the entries of an uncompressed ustar archive into a Map. */
function untar(buf) {
  const files = new Map();
  for (let off = 0; off + 512 <= buf.length && buf[off] !== 0; ) {
    const name = buf.toString("utf8", off, off + 100).replace(/\0.*$/, "");
    const size = parseInt(buf.toString("ascii", off + 124, off + 135), 8);
    files.set(name, buf.subarray(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** Read the entries of a zip written by buildZip (sizes come from the central directory). */
function unzip(buf) {
  const files = new Map();
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0; n--) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    files.set(name, method === 8 ? inflateRawSync(data) : data);
    p += 46 + nameLen + skip;
  }
  return files;
}

describe("native runtime packages", () => {
  it("names every package after the release version", () => {
    for (const name of Object.values(nativeFilenames(version))) assert.ok(name.includes(version), name);
  });

  it("builds the PHP zip reproducibly, with the release version in composer.json", () => {
    const zip = buildPhpZip(root, version);
    assert.deepEqual(zip, buildPhpZip(root, version));
    const files = unzip(zip);
    assert.deepEqual([...files.keys()], ["LICENSE", "composer.json", "src/callsign.php"]);
    const composer = JSON.parse(files.get("composer.json").toString());
    assert.equal(composer.name, "callsign/runtime");
    assert.equal(composer.version, version);
    assert.deepEqual(composer.autoload.files, ["src/callsign.php"]);
  });

  it("builds the gem reproducibly, with matching metadata and checksums", () => {
    const gem = buildGem(root, version);
    assert.deepEqual(gem, buildGem(root, version));
    const outer = untar(gem);
    assert.deepEqual([...outer.keys()], ["metadata.gz", "data.tar.gz", "checksums.yaml.gz"]);
    const metadata = gunzipSync(outer.get("metadata.gz")).toString();
    assert.match(metadata, /^name: callsign-runtime$/m);
    assert.match(metadata, new RegExp(`^  version: ${escapeRe(version)}$`, "m"));
    assert.match(metadata, /^- lib\/callsign\.rb$/m);
    const data = untar(gunzipSync(outer.get("data.tar.gz")));
    assert.equal(data.get("lib/callsign.rb").toString(), readFileSync(join(root, "runtimes/ruby/lib/callsign.rb"), "utf8").replace(/\r\n/g, "\n"));
    const checksums = gunzipSync(outer.get("checksums.yaml.gz")).toString();
    assert.match(checksums, /SHA256:\n {2}metadata\.gz: [0-9a-f]{64}\n {2}data\.tar\.gz: [0-9a-f]{64}\nSHA512:/);
  });

  it("writes a pom with the Maven coordinates and no build section", () => {
    const pom = buildPom(root, version);
    assert.match(pom, /<groupId>io\.github\.evangribar<\/groupId>/);
    assert.match(pom, new RegExp(`<artifactId>callsign-runtime</artifactId>\\s*<version>${escapeRe(version)}</version>`));
    assert.doesNotMatch(pom, /<build>|junit/);
  });

  it("refuses a version that does not match the sources", () => {
    assert.throws(() => buildGem(root, "9.9.9"), /does not match 9\.9\.9/);
    assert.throws(() => buildPom(root, "9.9.9"), /does not match 9\.9\.9/);
  });
});
