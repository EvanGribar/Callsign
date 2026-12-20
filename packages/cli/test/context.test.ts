import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

const SRC = `export function pay() {\n  throw new Error("card declined");\n}\n`;

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd: root,
    stdio: ["ignore", "pipe", "ignore"],
  })
    .toString()
    .trim();
}

describe("callsign context", () => {
  let fx: Fixture;
  afterEach(() => fx?.cleanup());

  async function setup() {
    fx = fixture({ "src/pay.ts": SRC });
    await fx.cli("generate");
    const code = Object.keys(JSON.parse(fx.read(".callsign/errors.json")).errors)[0]!;
    return code;
  }

  it("returns location, excerpt and history for a code", async () => {
    const code = await setup();
    git(fx.root, "init", "-q");
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "add pay");
    const r = await fx.cli("context", code, "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({
      command: "context",
      ok: true,
      code,
      type: "error",
      release: { status: "not-reported" },
    });
    expect(r.json.inspect.source).toMatchObject({ file: "src/pay.ts", symbol: "pay" });
    expect(r.json.excerpt.lines.some((l: { text: string }) => l.text.includes("card declined"))).toBe(true);
    expect(r.json.history[0].subject).toBe("add pay");
  });

  it("reads the code and release from a Sentry event, in any tag shape", async () => {
    const code = await setup();
    git(fx.root, "init", "-q");
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "release");
    const m = await fx.cli("manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");
    expect(m.code).toBe(0);
    fx.write("src/pay.ts", `// moved\n${fx.read("src/pay.ts")}`);
    for (const tags of [
      { "callsign.code": code },
      [["callsign.code", code]],
      [{ key: "callsign.code", value: code }],
    ]) {
      writeFileSync(
        join(fx.root, "event.json"),
        JSON.stringify({
          event_id: "abc",
          release: "1.0.0",
          environment: "prod",
          tags,
          exception: {
            values: [
              {
                type: "Error",
                value: "card declined",
                stacktrace: { frames: [{ filename: "src/pay.ts", function: "pay", lineno: 2, in_app: true }] },
              },
            ],
          },
        }),
      );
      const r = await fx.cli("context", "--event", "event.json", "--json");
      expect(r.code).toBe(0);
      expect(r.json.code).toBe(code);
      expect(r.json.release).toMatchObject({ status: "matched", reported: "1.0.0" });
      // The manifest was written before the "// moved" line was added, so the released location
      // is one line above where the code is now, and the released excerpt is the old source.
      const released = JSON.parse(fx.read("callsign-manifest-1.0.0.json")).errors[code];
      expect(r.json.release.released.line).toBe(released.line);
      const at = (lines: { line: number; text: string }[], n: number) => lines.find((l) => l.line === n)?.text;
      expect(at(r.json.release.releasedExcerpt.lines, released.line)).toContain("card declined");
      expect(r.json.release.releasedExcerpt.lines.some((l: { text: string }) => l.text.includes("// moved"))).toBe(
        false,
      );
      expect(at(r.json.excerpt.lines, r.json.inspect.source.line)).toContain("card declined");
      expect(r.json.inspect.source.line).toBe(released.line + 1);
      expect(r.json.excerpt.lines.some((l: { text: string }) => l.text.includes("// moved"))).toBe(true);
      expect(r.json.event).toMatchObject({ eventId: "abc", environment: "prod", exception: { type: "Error" } });
      expect(r.json.event.frames[0]).toMatchObject({ function: "pay", line: 2 });
    }
  });

  it("reads the released excerpt relative to the configured project", async () => {
    const file = "src/pay.ts";
    const nested = `apps/billing/${file}`;
    fx = fixture(
      {
        [file]: SRC.replace("card declined", "root decoy"),
        [nested]: SRC,
        "apps/billing/callsign.config.json": JSON.stringify({ namespace: "BILL" }),
      },
      null,
    );
    const cli = (...args: string[]) => fx.cli("--cwd", join(fx.root, "apps/billing"), ...args);
    const generated = await cli("generate", "--json");
    expect(generated.code).toBe(0);
    const code = generated.json.assigned[0].code;
    git(fx.root, "init", "-q");
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "release billing");
    const manifest = await cli("manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");
    expect(manifest.code).toBe(0);
    fx.write(nested, `// after release\n${fx.read(nested).replace("card declined", "card blocked")}`);

    const r = await cli("context", code, "--release", "1.0.0", "--json");
    expect(r.code).toBe(0);
    expect(r.json.release).toMatchObject({ status: "matched", released: { file }, releasedExcerpt: { file } });
    expect(r.json.excerpt.file).toBe(file);
    const live = r.json.excerpt.lines.map((line: { text: string }) => line.text).join("\n");
    const released = r.json.release.releasedExcerpt.lines.map((line: { text: string }) => line.text).join("\n");
    expect(live).toContain("card blocked");
    expect(live).toContain("// after release");
    expect(released).toContain("card declined");
    expect(released).not.toMatch(/root decoy|card blocked|after release/);
    expect(r.json.inspect.source.line).toBe(r.json.release.released.line + 1);
  });

  it("never treats an event's release as a file path", async () => {
    const code = await setup();
    git(fx.root, "init", "-q");
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "release");
    await fx.cli("manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");
    for (const release of ["callsign-manifest-1.0.0.json", "./callsign-manifest-1.0.0.json", "../x", "/etc/passwd"]) {
      writeFileSync(join(fx.root, "event.json"), JSON.stringify({ release, tags: { "callsign.code": code } }));
      const r = await fx.cli("context", "--event", "event.json", "--json");
      expect(r.code, release).toBe(0);
      expect(r.json.release.status, release).toBe("no-manifest");
      expect(r.json.release.manifest).toBeNull();
    }
    // An explicit --release may still name a file.
    const explicit = await fx.cli("context", code, "--release", "callsign-manifest-1.0.0.json", "--json");
    expect(explicit.json.release.status).toBe("matched");
  });

  it("explains a missing manifest, a missing tag and an unknown code", async () => {
    const code = await setup();
    const none = await fx.cli("context", code, "--release", "9.9.9", "--json");
    expect(none.json.release.status).toBe("no-manifest");
    expect(none.json.notes.join(" ")).toContain("No release manifest");

    writeFileSync(join(fx.root, "plain.json"), JSON.stringify({ tags: { env: "x" } }));
    const untagged = await fx.cli("context", "--event", "plain.json", "--json");
    expect(untagged.code).toBe(1);
    expect(untagged.json.error.type).toBe("no-code");

    const unknown = await fx.cli("context", "APP-00000000", "--json");
    expect(unknown.code).toBe(1);
    expect(unknown.json.error.type).toBe("not-found");

    writeFileSync(join(fx.root, "bad.json"), "{nope");
    const bad = await fx.cli("context", "--event", "bad.json", "--json");
    expect(bad.code).toBe(2);
    expect(bad.json.error.type).toBe("event-invalid");
  });

  it("marks explicit failure sites", async () => {
    fx = fixture({
      "src/sync.ts": `export function sync() {\n  try { fetch("x"); } catch {\n    // callsign:failure Sync failed\n  }\n}\n`,
    });
    await fx.cli("generate");
    const code = Object.keys(JSON.parse(fx.read(".callsign/errors.json")).errors)[0]!;
    const r = await fx.cli("context", code, "--json");
    expect(r.json.type).toBe("failure-site");
    expect(r.json.notes.join(" ")).toContain("explicit failure mark");
  });
});
