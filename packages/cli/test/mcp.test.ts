import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { TOOLS } from "../src/mcp/server.js";
import { fixture, type Fixture } from "./helpers.js";

const BIN = resolve(fileURLToPath(new URL("../dist/bin.js", import.meta.url)));

/** Sends newline-delimited JSON-RPC to `callsign mcp` and returns every reply. */
async function talk(root: string, messages: object[], rawLines: string[] = []): Promise<{ replies: any[]; stderr: string; status: number | null }> {
  const proc = spawn(process.execPath, [BIN, "--cwd", root, "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
  proc.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
  const exited = new Promise<number | null>((res) => proc.on("exit", (code) => res(code)));
  for (const l of rawLines) proc.stdin.write(`${l}\n`);
  for (const m of messages) proc.stdin.write(`${JSON.stringify(m)}\n`);
  proc.stdin.end();
  const status = await exited;
  const replies = stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return { replies, stderr, status };
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
const call = (id: number, name: string, args: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

describe("callsign mcp", () => {
  const fixtures: Fixture[] = [];
  afterEach(() => {
    while (fixtures.length) fixtures.pop()!.cleanup();
  });
  function project(): Fixture {
    const f = fixture({ "src/a.ts": 'export function a() { throw new Error("boom"); }\n' });
    fixtures.push(f);
    return f;
  }

  it("negotiates, lists only read-only tools and answers ping", async () => {
    const f = project();
    const { replies, stderr } = await talk(f.root, [INIT, INITIALIZED, { jsonrpc: "2.0", id: 2, method: "ping" }, { jsonrpc: "2.0", id: 3, method: "tools/list" }]);
    expect(stderr).toBe("");
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(replies[0].result.protocolVersion).toBe("2025-06-18");
    expect(replies[0].result.serverInfo.name).toBe("callsign");
    expect(replies[1].result).toEqual({});
    const tools = replies[2].result.tools as { name: string; annotations: any }[];
    expect(tools.map((t) => t.name)).toEqual(["callsign_inspect", "callsign_context", "callsign_check", "callsign_diff", "callsign_list"]);
    for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  });

  it("falls back to the latest protocol for an unknown version and rejects unknown methods", async () => {
    const f = project();
    const { replies } = await talk(f.root, [{ ...INIT, params: { protocolVersion: "1999-01-01" } }, { jsonrpc: "2.0", id: 2, method: "resources/list" }], ["not json"]);
    expect(replies[0].error.code).toBe(-32700);
    expect(replies[1].result.protocolVersion).toBe("2025-06-18");
    expect(replies[2].error.code).toBe(-32601);
  });

  it("returns the CLI's own JSON for inspect, context and check, without writing", async () => {
    const f = project();
    expect((await f.cli("generate")).code).toBe(0);
    const registryBefore = readFileSync(join(f.root, ".callsign/errors.json"), "utf8");
    const sourceBefore = f.read("src/a.ts");
    const code = /APP-[0-9A-F]{8}/.exec(sourceBefore)![0];
    const expected = await f.cli("inspect", code, "--json");
    const { replies } = await talk(f.root, [
      INIT,
      call(2, "callsign_inspect", { code: code.toLowerCase() }),
      call(3, "callsign_context", { codes: [code], lines: 2 }),
      call(4, "callsign_check", { paths: ["src"] }),
    ]);
    expect(replies[1].result.isError).toBeUndefined();
    expect(replies[1].result.structuredContent).toEqual(expected.json);
    expect(replies[2].result.structuredContent.ok).toBe(true);
    expect(replies[3].result.structuredContent.command).toBe("check");
    expect(f.read("src/a.ts")).toBe(sourceBefore);
    expect(readFileSync(join(f.root, ".callsign/errors.json"), "utf8")).toBe(registryBefore);
  });

  it("returns the registry list in the same shape as `callsign list --json`", async () => {
    const f = project();
    expect((await f.cli("generate")).code).toBe(0);
    const all = await f.cli("list", "--json");
    const filtered = await f.cli("list", "--json", "--status", "active", "--file", "src", "--search", "boom", "--symbol", "a", "--limit", "1");
    const largeLimit = await f.cli("list", "--json", "--limit", "5000");
    const { replies } = await talk(f.root, [
      INIT,
      call(2, "callsign_list", {}),
      call(3, "callsign_list", { status: "active", file: "src", search: "boom", symbol: "a", limit: 1 }),
      call(4, "callsign_list", { limit: 5000 }),
    ]);
    expect(replies[1].result.isError).toBeUndefined();
    expect(replies[1].result.structuredContent).toEqual(all.json);
    expect(replies[2].result.isError).toBeUndefined();
    expect(replies[2].result.structuredContent).toEqual(filtered.json);
    expect(replies[3].result.structuredContent).toEqual(largeLimit.json);
  });

  it("reports check issues without failing the call and never fixes them", async () => {
    const f = project(); // no generate: the throw has no code
    const before = f.read("src/a.ts");
    const { replies } = await talk(f.root, [INIT, call(2, "callsign_check", {})]);
    expect(replies[1].result.isError).toBeUndefined();
    expect(replies[1].result.structuredContent.ok).toBe(false);
    expect(f.read("src/a.ts")).toBe(before);
    expect(existsSync(join(f.root, ".callsign"))).toBe(false);
  });

  it("fails closed on bad input and paths outside the project", async () => {
    const f = project();
    const bad = [
      call(2, "callsign_inspect", { code: "nope" }),
      call(3, "callsign_inspect", { code: "APP-8F29C2A1", release: "--help" }),
      call(4, "callsign_inspect", { code: "APP-8F29C2A1", release: "../../etc/passwd" }),
      call(5, "callsign_inspect", { code: "APP-8F29C2A1", release: "/etc/passwd" }),
      call(6, "callsign_diff", { from: "main..other" }),
      call(7, "callsign_check", { paths: ["/etc"] }),
      call(8, "callsign_check", { paths: ["--fix"] }),
      call(9, "callsign_check", { fix: true }),
      call(10, "callsign_list", { status: "gone" }),
      call(11, "callsign_list", { file: "/etc/passwd" }),
      call(12, "callsign_list", { file: "../secret" }),
      call(13, "callsign_list", { file: "src/../../etc" }),
      call(14, "callsign_list", { file: "C:\\Windows" }),
      call(15, "callsign_list", { file: "--json" }),
      call(16, "callsign_list", { search: "--fix" }),
      call(17, "callsign_list", { kind: "Error\n" }),
      call(18, "callsign_list", { limit: 0 }),
      call(19, "callsign_list", { limit: "10" }),
      call(20, "callsign_list", { limit: 1.5 }),
      call(21, "callsign_list", { verbose: true }),
      call(22, "callsign_generate", {}),
    ];
    const { replies } = await talk(f.root, [INIT, ...bad]);
    for (const r of replies.slice(1, -1)) expect(r.result.isError, JSON.stringify(r)).toBe(true);
    expect(replies.at(-1)!.error.code).toBe(-32602);
    expect(existsSync(join(f.root, ".callsign"))).toBe(false);
    expect(readdirSync(f.root).sort()).toEqual(["callsign.config.json", "src"]);
  });

  it("exposes no tool that can mutate", () => {
    for (const t of TOOLS) {
      const props = Object.keys((t.inputSchema.properties ?? {}) as object);
      for (const forbidden of ["fix", "write", "unsafe", "out", "dryRun", "event", "sarifFile"]) expect(props).not.toContain(forbidden);
    }
  });
});
