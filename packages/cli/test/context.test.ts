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

  it("extracts codes, summaries, and provider labels for all five telemetry formats", async () => {
    const code = await setup();
    git(fx.root, "init", "-q");
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "release");
    await fx.cli("manifest", "--release", "1.2.0", "--out", "callsign-manifest-1.2.0.json");

    // 1. Sentry
    writeFileSync(
      join(fx.root, "sentry.json"),
      JSON.stringify({
        event_id: "evt-1",
        release: "1.2.0",
        environment: "prod",
        level: "error",
        contexts: { callsign: { code } },
        exception: { values: [{ type: "Error", value: "card declined" }] },
      }),
    );
    const sentryJson = await fx.cli("context", "--event", "sentry.json", "--json");
    expect(sentryJson.code).toBe(0);
    expect(sentryJson.json.event).toMatchObject({
      source: "sentry",
      eventId: "evt-1",
      release: "1.2.0",
      environment: "prod",
      level: "error",
      exception: { type: "Error", value: "card declined" },
    });
    const sentryText = await fx.cli("context", "--event", "sentry.json");
    expect(sentryText.code).toBe(0);
    expect(sentryText.out).toContain("Sentry event evt-1");

    // 2. RFC 9457 application/problem+json
    writeFileSync(
      join(fx.root, "problem.json"),
      JSON.stringify({
        type: "about:blank",
        title: "Payment Failed",
        status: 502,
        detail: "Card declined by processor",
        code,
        incidentId: "01M98Y1JXQXC2Y72EZ8C",
      }),
    );
    const problemJson = await fx.cli("context", "--event", "problem.json", "--json");
    expect(problemJson.code).toBe(0);
    expect(problemJson.json.code).toBe(code);
    expect(problemJson.json.event).toMatchObject({
      source: "problem-details",
      eventId: "01M98Y1JXQXC2Y72EZ8C",
      exception: { type: "Payment Failed", value: "Card declined by processor" },
    });
    const problemText = await fx.cli("context", "--event", "problem.json");
    expect(problemText.code).toBe(0);
    expect(problemText.out).toContain("Problem details 01M98Y1JXQXC2Y72EZ8C");
    expect(problemText.out).not.toContain("Sentry event");

    // A plain object with `code` but no problem-details fields is rejected as no-code.
    writeFileSync(join(fx.root, "not-problem.json"), JSON.stringify({ code }));
    const notProblem = await fx.cli("context", "--event", "not-problem.json", "--json");
    expect(notProblem.code).toBe(1);
    expect(notProblem.json.error.type).toBe("no-code");

    // 3a. OpenTelemetry span (map format)
    writeFileSync(
      join(fx.root, "otel-map.json"),
      JSON.stringify({
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        attributes: { "callsign.code": code },
        resource: { attributes: { "service.version": "1.2.0", "deployment.environment": "production" } },
        events: [
          {
            name: "exception",
            attributes: { "exception.type": "PaymentDeclined", "exception.message": "card declined" },
          },
        ],
      }),
    );
    const otelMapJson = await fx.cli("context", "--event", "otel-map.json", "--json");
    expect(otelMapJson.code).toBe(0);
    expect(otelMapJson.json.code).toBe(code);
    expect(otelMapJson.json.release).toMatchObject({ status: "matched", reported: "1.2.0" });
    expect(otelMapJson.json.event).toMatchObject({
      source: "opentelemetry",
      eventId: "00f067aa0ba902b7",
      release: "1.2.0",
      environment: "production",
      exception: { type: "PaymentDeclined", value: "card declined" },
    });
    const otelText = await fx.cli("context", "--event", "otel-map.json");
    expect(otelText.code).toBe(0);
    expect(otelText.out).toContain("OpenTelemetry span 00f067aa0ba902b7");
    expect(otelText.out).not.toContain("Sentry event");

    // 3b. OpenTelemetry span (OTLP array format + code inside span event attributes)
    writeFileSync(
      join(fx.root, "otel-otlp.json"),
      JSON.stringify({
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        attributes: [{ key: "http.method", value: { stringValue: "POST" } }],
        resource: {
          attributes: [
            { key: "service.version", value: { stringValue: "1.2.0" } },
            { key: "deployment.environment", value: { stringValue: "staging" } },
          ],
        },
        events: [
          {
            name: "exception",
            attributes: [
              { key: "callsign.code", value: { stringValue: code } },
              { key: "exception.type", value: { stringValue: "Error" } },
              { key: "exception.message", value: { stringValue: "card declined" } },
            ],
          },
        ],
      }),
    );
    const otelOtlpJson = await fx.cli("context", "--event", "otel-otlp.json", "--json");
    expect(otelOtlpJson.code).toBe(0);
    expect(otelOtlpJson.json.code).toBe(code);
    expect(otelOtlpJson.json.event).toMatchObject({
      source: "opentelemetry",
      eventId: "4bf92f3577b34da6a3ce929d0e0e4736",
      release: "1.2.0",
      environment: "staging",
      exception: { type: "Error", value: "card declined" },
    });

    // 4. PostHog exception ($exception_list and $exception_type/$exception_message)
    writeFileSync(
      join(fx.root, "posthog.json"),
      JSON.stringify({
        event: "$exception",
        uuid: "0195-posthog-uuid",
        distinct_id: "user-42",
        properties: {
          "callsign.code": code,
          $release: "1.2.0",
          $exception_list: [{ type: "PaymentDeclined", value: "card declined" }],
        },
      }),
    );
    const posthogJson = await fx.cli("context", "--event", "posthog.json", "--json");
    expect(posthogJson.code).toBe(0);
    expect(posthogJson.json.code).toBe(code);
    expect(posthogJson.json.release).toMatchObject({ status: "matched", reported: "1.2.0" });
    expect(posthogJson.json.event).toMatchObject({
      source: "posthog",
      eventId: "0195-posthog-uuid",
      release: "1.2.0",
      exception: { type: "PaymentDeclined", value: "card declined" },
    });
    const posthogText = await fx.cli("context", "--event", "posthog.json");
    expect(posthogText.code).toBe(0);
    expect(posthogText.out).toContain("PostHog event 0195-posthog-uuid");
    expect(posthogText.out).not.toContain("Sentry event");

    writeFileSync(
      join(fx.root, "posthog-flat.json"),
      JSON.stringify({
        distinct_id: "user-99",
        properties: {
          "callsign.code": code,
          $exception_type: "CheckoutError",
          $exception_message: "card declined flat",
        },
      }),
    );
    const posthogFlat = await fx.cli("context", "--event", "posthog-flat.json", "--json");
    expect(posthogFlat.code).toBe(0);
    expect(posthogFlat.json.event).toMatchObject({
      source: "posthog",
      eventId: "user-99",
      exception: { type: "CheckoutError", value: "card declined flat" },
    });

    // 5. Pino JSON log (numeric level + err, and string level + msg fallback)
    writeFileSync(
      join(fx.root, "pino.json"),
      JSON.stringify({
        level: 50,
        time: 1700000000000,
        "callsign.code": code,
        err: { type: "PaymentDeclined", message: "card declined" },
        msg: "checkout failed",
      }),
    );
    const pinoJson = await fx.cli("context", "--event", "pino.json", "--json");
    expect(pinoJson.code).toBe(0);
    expect(pinoJson.json.code).toBe(code);
    expect(pinoJson.json.event).toMatchObject({
      source: "pino",
      level: "error",
      exception: { type: "PaymentDeclined", value: "card declined" },
    });
    const pinoText = await fx.cli("context", "--event", "pino.json");
    expect(pinoText.code).toBe(0);
    expect(pinoText.out).toContain("Pino log");
    expect(pinoText.out).not.toContain("Sentry event");

    writeFileSync(
      join(fx.root, "pino-msg.json"),
      JSON.stringify({ level: "warn", "callsign.code": code, msg: "fallback message" }),
    );
    const pinoMsg = await fx.cli("context", "--event", "pino-msg.json", "--json");
    expect(pinoMsg.code).toBe(0);
    expect(pinoMsg.json.event).toMatchObject({
      source: "pino",
      level: "warn",
      exception: { type: null, value: "fallback message" },
    });

    // Event-supplied release from non-Sentry providers still cannot traverse paths.
    writeFileSync(
      join(fx.root, "posthog-traversal.json"),
      JSON.stringify({ properties: { "callsign.code": code, $release: "callsign-manifest-1.2.0.json" } }),
    );
    const traversal = await fx.cli("context", "--event", "posthog-traversal.json", "--json");
    expect(traversal.code).toBe(0);
    expect(traversal.json.release.status).toBe("no-manifest");
  });

  it("supports --manifest as an alias for --release and rejects conflicting values", async () => {
    const code = await setup();
    git(fx.root, "init", "-q");
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "release");
    await fx.cli("manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");

    const byVersion = await fx.cli("context", code, "--manifest", "1.0.0", "--json");
    expect(byVersion.code).toBe(0);
    expect(byVersion.json.release).toMatchObject({ status: "matched", reported: "1.0.0" });

    const byFile = await fx.cli("context", code, "--manifest", "callsign-manifest-1.0.0.json", "--json");
    expect(byFile.code).toBe(0);
    expect(byFile.json.release.status).toBe("matched");

    const same = await fx.cli("context", code, "--release", "1.0.0", "--manifest", "1.0.0", "--json");
    expect(same.code).toBe(0);
    expect(same.json.release.status).toBe("matched");

    const conflict = await fx.cli("context", code, "--release", "1.0.0", "--manifest", "2.0.0", "--json");
    expect(conflict.code).toBe(2);
    expect(conflict.json.error.type).toBe("config-invalid");
  });

  it("resolves multiple codes in batch mode while keeping single-code output unchanged", async () => {
    fx = fixture({
      "src/pay.ts": `export function pay() {\n  throw new Error("card declined");\n}\nexport function refund() {\n  throw new Error("refund failed");\n}\n`,
    });
    await fx.cli("generate");
    const codes = Object.keys(JSON.parse(fx.read(".callsign/errors.json")).errors).sort();
    expect(codes).toHaveLength(2);
    const [c1, c2] = codes as [string, string];

    // Batch success (--json)
    const batch = await fx.cli("context", c1, c2, "--json");
    expect(batch.code).toBe(0);
    expect(batch.json).toMatchObject({ schemaVersion: 1, command: "context", ok: true, count: 2 });
    expect(batch.json.results.map((r: { code: string }) => r.code)).toEqual([c1, c2]);
    expect(batch.json.results[0].inspect.source.file).toBe("src/pay.ts");
    expect(batch.json.results[1].inspect.source.file).toBe("src/pay.ts");

    // Batch text mode prints separated sections
    const batchText = await fx.cli("context", c1, c2);
    expect(batchText.code).toBe(0);
    expect(batchText.out).toContain(`Error: ${c1}`);
    expect(batchText.out).toContain(`Error: ${c2}`);
    expect(batchText.out).toContain("---");

    // Batch partial failure exits 1 and includes both successful and failed entries
    const partial = await fx.cli("context", c1, "APP-00000000", "--json");
    expect(partial.code).toBe(1);
    expect(partial.json).toMatchObject({ ok: false, count: 2 });
    expect(partial.json.results[0]).toMatchObject({ code: c1, type: "error" });
    expect(partial.json.results[1]).toMatchObject({ code: "APP-00000000", ok: false, error: { type: "not-found" } });

    // Combining --event with two or more explicit codes is rejected with exit 2
    writeFileSync(join(fx.root, "event.json"), JSON.stringify({ tags: { "callsign.code": c1 } }));
    const invalidCombo = await fx.cli("context", c1, c2, "--event", "event.json", "--json");
    expect(invalidCombo.code).toBe(2);
    expect(invalidCombo.json.error.type).toBe("config-invalid");
  });
});
