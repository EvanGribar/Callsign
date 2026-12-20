import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_OLD_VERSIONS,
  capabilitiesForVersion,
  compareSemver,
  parseOldVersions,
} from "../verify-upgrade.mjs";

describe("verify-upgrade helpers", () => {
  it("compares semantic versions accurately", () => {
    assert.ok(compareSemver("0.5.0", "0.6.0") < 0);
    assert.equal(compareSemver("0.6.0", "0.6.0"), 0);
    assert.equal(compareSemver("v0.6.0", "0.6.0"), 0);
    assert.ok(compareSemver("0.6.1", "0.6.0") > 0);
    assert.ok(compareSemver("1.0.0", "0.6.0") > 0);
  });

  it("models version capabilities by base release version", () => {
    assert.deepEqual(capabilitiesForVersion("0.5.0"), {
      supportsFailureMarks: false,
      supportsSchemaV2: false,
    });
    assert.deepEqual(capabilitiesForVersion("0.5.9"), {
      supportsFailureMarks: false,
      supportsSchemaV2: false,
    });
    assert.deepEqual(capabilitiesForVersion("0.6.0"), {
      supportsFailureMarks: true,
      supportsSchemaV2: true,
    });
    assert.deepEqual(capabilitiesForVersion("0.7.0"), {
      supportsFailureMarks: true,
      supportsSchemaV2: true,
    });
  });

  it("parses repeated and comma-separated --old-version flags with default matrix", () => {
    assert.deepEqual(DEFAULT_OLD_VERSIONS, ["0.5.0", "0.6.0"]);
    assert.deepEqual(parseOldVersions(undefined), ["0.5.0", "0.6.0"]);
    assert.deepEqual(parseOldVersions([]), ["0.5.0", "0.6.0"]);
    assert.deepEqual(parseOldVersions(["0.5.0"]), ["0.5.0"]);
    assert.deepEqual(parseOldVersions(["0.6.0"]), ["0.6.0"]);
    assert.deepEqual(parseOldVersions(["0.5.0", "0.6.0"]), ["0.5.0", "0.6.0"]);
    assert.deepEqual(parseOldVersions(["0.5.0,0.6.0"]), ["0.5.0", "0.6.0"]);
    assert.deepEqual(parseOldVersions(["0.5.0, 0.6.0", "0.5.0"]), ["0.5.0", "0.6.0"]);
  });
});
