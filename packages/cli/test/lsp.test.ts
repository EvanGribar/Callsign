import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LineIndex, type CodeAction, type Diagnostic, type Hover, type Location, type TextEdit, type WorkspaceEdit } from "../src/lsp/protocol.js";
import { fixture, type Fixture } from "./helpers.js";

const BIN = resolve(fileURLToPath(new URL("../dist/bin.js", import.meta.url)));

interface PublishedDiagnostics {
  uri: string;
  diagnostics: Diagnostic[];
}

class LspTestClient {
  private readonly proc: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private diagQueue: PublishedDiagnostics[] = [];
  private diagWaiters: { predicate: (d: PublishedDiagnostics) => boolean; resolve: (d: PublishedDiagnostics) => void; timer: ReturnType<typeof setTimeout> }[] = [];
  public stderrText = "";
  public exited: Promise<number | null>;

  constructor(args: string[]) {
    this.proc = spawn(process.execPath, [BIN, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrText += chunk.toString("utf8");
    });
    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    this.exited = new Promise((res) => {
      this.proc.on("exit", (code) => res(code));
    });
  }

  private drain(): void {
    const delim = Buffer.from("\r\n\r\n");
    for (;;) {
      const idx = this.buffer.indexOf(delim);
      if (idx < 0) return;
      const header = this.buffer.subarray(0, idx).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        throw new Error(`Non-protocol stdout received from LSP server: ${JSON.stringify(header)}`);
      }
      const len = Number.parseInt(m[1]!, 10);
      const start = idx + delim.length;
      if (this.buffer.length < start + len) return;
      const body = this.buffer.subarray(start, start + len).toString("utf8");
      this.buffer = this.buffer.subarray(start + len);
      const msg = JSON.parse(body) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } };
      if (msg.id !== undefined && msg.method === undefined) {
        const waiter = this.pending.get(msg.id);
        if (waiter) {
          this.pending.delete(msg.id);
          if (msg.error) waiter.reject(new Error(msg.error.message));
          else waiter.resolve(msg.result);
        }
      } else if (msg.method === "textDocument/publishDiagnostics") {
        const payload = msg.params as PublishedDiagnostics;
        const idxWaiter = this.diagWaiters.findIndex((w) => w.predicate(payload));
        if (idxWaiter >= 0) {
          const [waiter] = this.diagWaiters.splice(idxWaiter, 1);
          clearTimeout(waiter!.timer);
          waiter!.resolve(payload);
        } else {
          this.diagQueue.push(payload);
        }
      }
    }
  }

  private write(msg: object): void {
    const payload = Buffer.from(JSON.stringify(msg), "utf8");
    const header = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, "ascii");
    this.proc.stdin.write(Buffer.concat([header, payload]));
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`LSP request timed out: ${method}`));
      }, 5000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          res(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  waitForDiagnostics(uri: string, predicate?: (diags: Diagnostic[]) => boolean, timeoutMs = 4000): Promise<Diagnostic[]> {
    const matches = (d: PublishedDiagnostics) => d.uri === uri && (!predicate || predicate(d.diagnostics));
    const existingIdx = this.diagQueue.findIndex(matches);
    if (existingIdx >= 0) {
      const [found] = this.diagQueue.splice(existingIdx, 1);
      return Promise.resolve(found!.diagnostics);
    }
    return new Promise<Diagnostic[]>((res, rej) => {
      const timer = setTimeout(() => {
        const i = this.diagWaiters.findIndex((w) => w.timer === timer);
        if (i >= 0) this.diagWaiters.splice(i, 1);
        rej(new Error(`Timed out waiting for diagnostics on ${uri}`));
      }, timeoutMs);
      this.diagWaiters.push({
        predicate: matches,
        resolve: (d) => res(d.diagnostics),
        timer,
      });
    });
  }

  async shutdownAndExit(): Promise<number | null> {
    await this.request("shutdown");
    this.notify("exit");
    return this.exited;
  }

  kill(): void {
    if (!this.proc.killed) this.proc.kill();
  }
}

function applyTextEdits(text: string, edits: TextEdit[]): string {
  const index = new LineIndex(text);
  const converted = edits
    .map((e) => ({ start: index.offsetAt(e.range.start), end: index.offsetAt(e.range.end), newText: e.newText }))
    .sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  for (const e of converted) {
    out = out.slice(0, e.start) + e.newText + out.slice(e.end);
  }
  return out;
}

function applyWorkspaceEditToDisk(edit: WorkspaceEdit): void {
  if (edit.documentChanges) {
    for (const change of edit.documentChanges) {
      if ("kind" in change && change.kind === "create") {
        const p = fileURLToPath(change.uri);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, "");
      } else if ("textDocument" in change) {
        const p = fileURLToPath(change.textDocument.uri);
        mkdirSync(dirname(p), { recursive: true });
        const cur = (() => {
          try {
            return readFileSync(p, "utf8");
          } catch {
            return "";
          }
        })();
        writeFileSync(p, applyTextEdits(cur, change.edits));
      }
    }
    return;
  }
  if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      const p = fileURLToPath(uri);
      mkdirSync(dirname(p), { recursive: true });
      const cur = (() => {
        try {
          return readFileSync(p, "utf8");
        } catch {
          return "";
        }
      })();
      writeFileSync(p, applyTextEdits(cur, edits));
    }
  }
}

describe("callsign lsp", () => {
  const fixtures: Fixture[] = [];
  const clients: LspTestClient[] = [];

  afterEach(() => {
    while (clients.length) clients.pop()!.kill();
    while (fixtures.length) fixtures.pop()!.cleanup();
  });

  function makeFixture(...args: Parameters<typeof fixture>): Fixture {
    const f = fixture(...args);
    fixtures.push(f);
    return f;
  }

  function spawnLsp(args: string[]): LspTestClient {
    const c = new LspTestClient(args);
    clients.push(c);
    return c;
  }

  it("completes initialize/initialized/shutdown/exit handshake and advertises capabilities", async () => {
    const f = makeFixture({ "src/a.ts": `export function ok() { return 1; }\n` });
    const client = spawnLsp(["--cwd", f.root, "lsp"]);

    const initResult = await client.request<{ capabilities: Record<string, unknown>; serverInfo: { name: string } }>("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(f.root).href,
      capabilities: {},
    });

    expect(initResult.serverInfo.name).toBe("callsign");
    expect(initResult.capabilities.hoverProvider).toBe(true);
    expect(initResult.capabilities.definitionProvider).toBe(true);
    expect(initResult.capabilities.codeActionProvider).toBeTruthy();
    expect(initResult.capabilities.textDocumentSync).toBeTruthy();

    client.notify("initialized", {});
    const exitCode = await client.shutdownAndExit();
    expect(exitCode).toBe(0);
  });

  it("publishes accurate inline diagnostics for missing, invalid, duplicate, retired, unresolved, stale, and parse errors", async () => {
    const f = makeFixture(
      {
        "src/orig.ts": `import { identify } from "@callsign-dev/runtime";\nexport function orig() {\n  throw identify(new Error("orig"), "APP-11111111");\n}\n`,
        "src/test.ts": [
          `import { identify } from "@callsign-dev/runtime";`,
          `export function demo(flag: boolean, maker: () => unknown) {`,
          `  if (flag) throw new Error("unidentified");`,
          `  throw identify(new Error("bad"), "WRONG-00000000");`,
          `  throw identify(new Error("dup"), "APP-11111111");`,
          `  throw identify(new Error("reused"), "APP-22222222");`,
          `  throw maker();`,
          `}`,
          `export function failureCase() {`,
          `  // callsign:failure APP-33333333 fallback`,
          `  return "APP-44444444";`,
          `}`,
        ].join("\n") + "\n",
        ".callsign/errors.json": JSON.stringify(
          {
            schemaVersion: 2,
            namespace: "APP",
            errors: {
              "APP-11111111": { status: "active", file: "src/orig.ts", symbol: "orig", kind: "Error", message: "orig" },
              "APP-22222222": { status: "retired", file: "src/old.ts", symbol: "oldFn", kind: "Error", message: "old msg" },
              "APP-33333333": { status: "active", type: "failure-site", file: "src/test.ts", symbol: "failureCase", kind: null, message: "fallback" },
              "APP-44444444": { status: "retired", type: "failure-site", file: "src/test.ts", symbol: "failureCase", kind: null, message: "fallback" },
            },
          },
          null,
          2,
        ),
      },
      {
        namespace: "APP",
        include: ["src/**/*.ts"],
        enforcement: "strict",
        exposure: "strict",
      },
    );

    const client = spawnLsp(["--cwd", f.root, "lsp"]);
    await client.request("initialize", { rootUri: pathToFileURL(f.root).href, capabilities: {} });
    client.notify("initialized", {});

    const uri = pathToFileURL(join(f.root, "src/test.ts")).href;
    const text = f.read("src/test.ts");
    const diagsPromise = client.waitForDiagnostics(uri);
    client.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "typescript", version: 1, text },
    });
    const diags = await diagsPromise;

    const byCode = new Map(diags.map((d) => [d.code, d]));
    expect(byCode.has("missing-identifier")).toBe(true);
    expect(byCode.get("missing-identifier")!.range.start.line).toBe(2);
    expect(byCode.get("missing-identifier")!.range.start.character).toBe(18);

    expect(byCode.has("invalid-identifier")).toBe(true);
    expect(byCode.get("invalid-identifier")!.range.start.line).toBe(3);

    expect(byCode.has("duplicate-identifier")).toBe(true);
    expect(byCode.get("duplicate-identifier")!.range.start.line).toBe(4);

    expect(byCode.has("retired-code-reused")).toBe(true);
    expect(byCode.get("retired-code-reused")!.range.start.line).toBe(5);

    expect(byCode.has("unresolved-error")).toBe(true);
    expect(byCode.get("unresolved-error")!.range.start.line).toBe(6);

    expect(byCode.has("stale-code-reference")).toBe(true);
    expect(byCode.get("stale-code-reference")!.range.start.line).toBe(10);

    // Edit to introduce a syntax error (debounced didChange)
    const parseDiagPromise = client.waitForDiagnostics(uri, (ds) => ds.some((d) => d.code === "parse-error"));
    client.notify("textDocument/didChange", {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: "export function broken( {\n" }],
    });
    const parseDiags = await parseDiagPromise;
    expect(parseDiags.length).toBe(1);
    expect(parseDiags[0]!.code).toBe("parse-error");

    expect(await client.shutdownAndExit()).toBe(0);
  });

  it.each([
    ["an existing file", "export function copy() { return 1; }"],
    ["a new file", null],
    ["a file with a syntax error on disk", "export function broken( {"],
  ])("clears duplicate diagnostics after discarding edits in %s", async (_file, diskText) => {
    const identify = `import { identify } from "@callsign-dev/runtime";`;
    const original = `${identify}\nexport function original() { throw identify(new Error("original"), "APP-11111111"); }`;
    const duplicate = `${identify}\nexport function copy() { throw identify(new Error("copy"), "APP-11111111"); }`;
    const f = makeFixture({ "src/original.ts": original });
    if (diskText !== null) f.write("src/copy.ts", diskText);
    const client = spawnLsp(["--cwd", f.root, "lsp"]);
    await client.request("initialize", { rootUri: pathToFileURL(f.root).href, capabilities: {} });

    const originalUri = pathToFileURL(join(f.root, "src/original.ts")).href;
    const copyUri = pathToFileURL(join(f.root, "src/copy.ts")).href;
    client.notify("textDocument/didOpen", {
      textDocument: { uri: originalUri, languageId: "typescript", version: 1, text: original },
    });
    expect(await client.waitForDiagnostics(originalUri)).toEqual([]);

    client.notify("textDocument/didOpen", {
      textDocument: { uri: copyUri, languageId: "typescript", version: 1, text: duplicate },
    });
    expect((await client.waitForDiagnostics(copyUri)).map((d) => d.code)).toEqual(["duplicate-identifier"]);
    expect((await client.waitForDiagnostics(originalUri)).map((d) => d.code)).toEqual(["duplicate-identifier"]);

    client.notify("textDocument/didClose", { textDocument: { uri: copyUri } });
    expect(await client.waitForDiagnostics(copyUri)).toEqual([]);
    expect(await client.waitForDiagnostics(originalUri)).toEqual([]);
    expect(await client.shutdownAndExit()).toBe(0);
  });

  it("provides quickfix for unidentified error that updates source and registry so callsign check passes", async () => {
    const f = makeFixture({
      "src/app.ts": `export function fail() {\n  throw new Error("boom");\n}\n`,
    });

    const client = spawnLsp(["--cwd", f.root, "lsp"]);
    await client.request("initialize", {
      rootUri: pathToFileURL(f.root).href,
      capabilities: {
        workspace: { workspaceEdit: { documentChanges: true, resourceOperations: ["create"] } },
      },
    });
    client.notify("initialized", {});

    const uri = pathToFileURL(join(f.root, "src/app.ts")).href;
    const text = f.read("src/app.ts");
    const diagsPromise = client.waitForDiagnostics(uri);
    client.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "typescript", version: 1, text },
    });
    const diags = await diagsPromise;
    expect(diags.map((d) => d.code)).toEqual(["missing-identifier"]);

    const actions = await client.request<CodeAction[]>("textDocument/codeAction", {
      textDocument: { uri },
      range: diags[0]!.range,
      context: { diagnostics: diags, only: ["quickfix"] },
    });

    expect(actions.length).toBe(1);
    expect(actions[0]!.kind).toBe("quickfix");
    expect(actions[0]!.edit).toBeDefined();

    applyWorkspaceEditToDisk(actions[0]!.edit!);
    const updatedSource = f.read("src/app.ts");
    expect(updatedSource).toContain(`import { identify } from "@callsign-dev/runtime";`);
    expect(updatedSource).toMatch(/identify\(new Error\("boom"\), "APP-[0-9A-F]{8}"\)/);

    const checkResult = await f.cli("check", "--json");
    expect(checkResult.code).toBe(0);
    expect(checkResult.json.ok).toBe(true);

    expect(await client.shutdownAndExit()).toBe(0);
  });

  it("provides quickfix for duplicate copy and retired-code-reused while preserving original and retired registry entries", async () => {
    const f = makeFixture({
      "src/app.ts": [
        `import { identify } from "@callsign-dev/runtime";`,
        `export function originalFn() {`,
        `  throw identify(new Error("same"), "APP-11111111");`,
        `}`,
        `export function copiedFn() {`,
        `  throw identify(new Error("same"), "APP-11111111");`,
        `}`,
        `export function reusedFn() {`,
        `  throw identify(new Error("new err"), "APP-99999999");`,
        `}`,
      ].join("\n") + "\n",
      ".callsign/errors.json": JSON.stringify(
        {
          schemaVersion: 1,
          namespace: "APP",
          errors: {
            "APP-11111111": { status: "active", file: "src/app.ts", symbol: "originalFn", kind: "Error", message: "same" },
            "APP-99999999": { status: "retired", file: "src/removed.ts", symbol: "removedFn", kind: "Error", message: "gone" },
          },
        },
        null,
        2,
      ) + "\n",
    });

    const client = spawnLsp(["--cwd", f.root, "lsp"]);
    await client.request("initialize", { rootUri: pathToFileURL(f.root).href, capabilities: {} });
    client.notify("initialized", {});

    const uri = pathToFileURL(join(f.root, "src/app.ts")).href;
    const text = f.read("src/app.ts");
    const diagsPromise = client.waitForDiagnostics(uri);
    client.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "typescript", version: 1, text },
    });
    const diags = await diagsPromise;

    // Request source.fixAll to fix both duplicate copy and reused retired code atomically
    const actions = await client.request<CodeAction[]>("textDocument/codeAction", {
      textDocument: { uri },
      range: { start: { line: 0, character: 0 }, end: { line: 10, character: 0 } },
      context: { diagnostics: diags, only: ["source.fixAll"] },
    });

    expect(actions.length).toBe(1);
    expect(actions[0]!.kind).toBe("source.fixAll.callsign");
    applyWorkspaceEditToDisk(actions[0]!.edit!);

    const updated = f.read("src/app.ts");
    // Original keeps APP-11111111
    expect(updated).toContain(`export function originalFn() {\n  throw identify(new Error("same"), "APP-11111111");`);
    // Copy got a new code (not APP-11111111)
    expect(updated.match(/APP-11111111/g)?.length).toBe(1);
    // Retired code was replaced in source
    expect(updated).not.toContain("APP-99999999");

    // Retired registry entry must still exist and stay retired!
    const registry = JSON.parse(f.read(".callsign/errors.json"));
    expect(registry.errors["APP-99999999"]).toEqual({
      status: "retired",
      file: "src/removed.ts",
      symbol: "removedFn",
      kind: "Error",
      message: "gone",
    });

    const checkResult = await f.cli("check", "--json");
    expect(checkResult.code).toBe(0);
    expect(checkResult.json.ok).toBe(true);

    expect(await client.shutdownAndExit()).toBe(0);
  });

  it("supports hover on active/retired codes and callsign:failure comments, and Go to Definition", async () => {
    const f = makeFixture({
      "src/errors.ts": [
        `import { identify } from "@callsign-dev/runtime";`,
        `export function checkout(id: string) {`,
        `  throw identify(new Error(\`Order \${id} failed\`), "APP-AAAAAAAA");`,
        `}`,
        `export function fallback() {`,
        `  // callsign:failure APP-BBBBBBBB cache miss`,
        `  return "APP-AAAAAAAA";`,
        `}`,
        `export const oldRef = "APP-CCCCCCCC";`,
      ].join("\n") + "\n",
      ".callsign/errors.json": JSON.stringify(
        {
          schemaVersion: 2,
          namespace: "APP",
          errors: {
            "APP-AAAAAAAA": { status: "active", file: "src/errors.ts", symbol: "checkout", kind: "Error", message: null },
            "APP-BBBBBBBB": { status: "active", type: "failure-site", file: "src/errors.ts", symbol: "fallback", kind: null, message: "cache miss" },
            "APP-CCCCCCCC": { status: "retired", file: "src/legacy.ts", symbol: "legacyFn", kind: "TypeError", message: "legacy failure" },
          },
        },
        null,
        2,
      ) + "\n",
    });

    const client = spawnLsp(["--cwd", f.root, "lsp"]);
    await client.request("initialize", { rootUri: pathToFileURL(f.root).href, capabilities: {} });
    client.notify("initialized", {});

    const uri = pathToFileURL(join(f.root, "src/errors.ts")).href;
    const text = f.read("src/errors.ts");
    const diagsPromise = client.waitForDiagnostics(uri);
    client.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "typescript", version: 1, text },
    });
    await diagsPromise;

    // 1. Hover over active code with template message pattern
    const hoverActive = await client.request<Hover | null>("textDocument/hover", {
      textDocument: { uri },
      position: { line: 2, character: 55 },
    });
    expect(hoverActive).not.toBeNull();
    expect(hoverActive!.contents.value).toContain("APP-AAAAAAAA");
    expect(hoverActive!.contents.value).toContain("active");
    expect(hoverActive!.contents.value).toContain("Error");
    expect(hoverActive!.contents.value).toContain("checkout");
    expect(hoverActive!.contents.value).toContain("Order ${…} failed");

    // 2. Hover over callsign:failure comment code
    const hoverMark = await client.request<Hover | null>("textDocument/hover", {
      textDocument: { uri },
      position: { line: 5, character: 25 },
    });
    expect(hoverMark).not.toBeNull();
    expect(hoverMark!.contents.value).toContain("APP-BBBBBBBB");
    expect(hoverMark!.contents.value).toContain("cache miss");

    // 3. Hover over retired code literal
    const hoverRetired = await client.request<Hover | null>("textDocument/hover", {
      textDocument: { uri },
      position: { line: 8, character: 26 },
    });
    expect(hoverRetired).not.toBeNull();
    expect(hoverRetired!.contents.value).toContain("APP-CCCCCCCC");
    expect(hoverRetired!.contents.value).toContain("retired");
    expect(hoverRetired!.contents.value).toContain("TypeError");
    expect(hoverRetired!.contents.value).toContain("legacy failure");

    // 4. Go to Definition from string reference on line 6 -> jumps to error site on line 2
    const def = await client.request<Location | null>("textDocument/definition", {
      textDocument: { uri },
      position: { line: 6, character: 14 },
    });
    expect(def).not.toBeNull();
    expect(def!.uri).toBe(uri);
    expect(def!.range.start.line).toBe(2);

    expect(await client.shutdownAndExit()).toBe(0);
  });

  it("ignores document URIs outside the configured project root", async () => {
    const f = makeFixture({ "src/a.ts": `export const x = 1;\n` });
    const outside = makeFixture({ "src/outside.ts": `export function f() { throw new Error("nope"); }\n` });

    const client = spawnLsp(["--cwd", f.root, "lsp"]);
    await client.request("initialize", { rootUri: pathToFileURL(f.root).href, capabilities: {} });
    client.notify("initialized", {});

    const outsideUri = pathToFileURL(join(outside.root, "src/outside.ts")).href;
    client.notify("textDocument/didOpen", {
      textDocument: { uri: outsideUri, languageId: "typescript", version: 1, text: outside.read("src/outside.ts") },
    });

    const actions = await client.request<CodeAction[]>("textDocument/codeAction", {
      textDocument: { uri: outsideUri },
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 40 } },
      context: { diagnostics: [] },
    });
    expect(actions).toEqual([]);

    const hover = await client.request<Hover | null>("textDocument/hover", {
      textDocument: { uri: outsideUri },
      position: { line: 0, character: 10 },
    });
    expect(hover).toBeNull();

    expect(await client.shutdownAndExit()).toBe(0);
  });

  it("refreshes diagnostics when registry changes externally", async () => {
    const f = makeFixture({
      "src/app.ts": `import { identify } from "@callsign-dev/runtime";\nexport function fn() {\n  throw identify(new Error("new"), "APP-77777777");\n}\n`,
      ".callsign/errors.json": JSON.stringify({ schemaVersion: 1, namespace: "APP", errors: {} }, null, 2) + "\n",
    });

    const client = spawnLsp(["--cwd", f.root, "lsp"]);
    await client.request("initialize", { rootUri: pathToFileURL(f.root).href, capabilities: {} });
    client.notify("initialized", {});

    const uri = pathToFileURL(join(f.root, "src/app.ts")).href;
    const initialDiagsPromise = client.waitForDiagnostics(uri);
    client.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "typescript", version: 1, text: f.read("src/app.ts") },
    });
    const initialDiags = await initialDiagsPromise;
    expect(initialDiags).toEqual([]);

    // Externally update registry to mark APP-77777777 as retired from a different error
    const updatedDiagsPromise = client.waitForDiagnostics(uri, (ds) => ds.some((d) => d.code === "retired-code-reused"));
    f.write(
      ".callsign/errors.json",
      JSON.stringify(
        {
          schemaVersion: 1,
          namespace: "APP",
          errors: {
            "APP-77777777": { status: "retired", file: "src/other.ts", symbol: "otherFn", kind: "Error", message: "other" },
          },
        },
        null,
        2,
      ) + "\n",
    );
    // Notify via workspace/didChangeWatchedFiles (works deterministically across all filesystems)
    client.notify("workspace/didChangeWatchedFiles", {
      changes: [{ uri: pathToFileURL(join(f.root, ".callsign/errors.json")).href, type: 2 }],
    });

    const updatedDiags = await updatedDiagsPromise;
    expect(updatedDiags.some((d) => d.code === "retired-code-reused")).toBe(true);

    expect(await client.shutdownAndExit()).toBe(0);
  });

  it("supports multi-project monorepos with distinct namespaces", async () => {
    const f = makeFixture(
      {
        "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }),
        "packages/api/package.json": JSON.stringify({ name: "@mono/api" }),
        "packages/api/callsign.config.json": JSON.stringify({ namespace: "API", include: ["src/**/*.ts"] }),
        "packages/api/src/index.ts": `export function apiFail() {\n  throw new Error("api boom");\n}\n`,
        "packages/web/package.json": JSON.stringify({ name: "@mono/web" }),
        "packages/web/callsign.config.json": JSON.stringify({ namespace: "WEB", include: ["src/**/*.ts"] }),
        "packages/web/src/index.ts": `import { identify } from "@callsign-dev/runtime";\nexport function webFail() {\n  throw identify(new Error("web boom"), "WEB-12345678");\n}\n`,
        "packages/web/.callsign/errors.json": JSON.stringify(
          {
            schemaVersion: 1,
            namespace: "WEB",
            errors: {
              "WEB-12345678": { status: "active", file: "src/index.ts", symbol: "webFail", kind: "Error", message: "web boom" },
            },
          },
          null,
          2,
        ) + "\n",
      },
      null,
    );

    const client = spawnLsp(["--cwd", f.root, "lsp"]);
    await client.request("initialize", { rootUri: pathToFileURL(f.root).href, capabilities: {} });
    client.notify("initialized", {});

    // 1. Open packages/api/src/index.ts -> missing-identifier -> quickfix mints API-XXXXXXXX
    const apiUri = pathToFileURL(join(f.root, "packages/api/src/index.ts")).href;
    const apiDiagsPromise = client.waitForDiagnostics(apiUri);
    client.notify("textDocument/didOpen", {
      textDocument: { uri: apiUri, languageId: "typescript", version: 1, text: f.read("packages/api/src/index.ts") },
    });
    const apiDiags = await apiDiagsPromise;
    expect(apiDiags.map((d) => d.code)).toEqual(["missing-identifier"]);

    const apiActions = await client.request<CodeAction[]>("textDocument/codeAction", {
      textDocument: { uri: apiUri },
      range: apiDiags[0]!.range,
      context: { diagnostics: apiDiags, only: ["quickfix"] },
    });
    expect(apiActions.length).toBe(1);
    applyWorkspaceEditToDisk(apiActions[0]!.edit!);
    expect(f.read("packages/api/src/index.ts")).toMatch(/API-[0-9A-F]{8}/);

    // 2. Open packages/web/src/index.ts -> hover over WEB-12345678
    const webUri = pathToFileURL(join(f.root, "packages/web/src/index.ts")).href;
    const webDiagsPromise = client.waitForDiagnostics(webUri);
    client.notify("textDocument/didOpen", {
      textDocument: { uri: webUri, languageId: "typescript", version: 1, text: f.read("packages/web/src/index.ts") },
    });
    expect(await webDiagsPromise).toEqual([]);

    const hover = await client.request<Hover | null>("textDocument/hover", {
      textDocument: { uri: webUri },
      position: { line: 2, character: 45 },
    });
    expect(hover).not.toBeNull();
    expect(hover!.contents.value).toContain("WEB-12345678");
    expect(hover!.contents.value).toContain("web boom");

    // Verify whole workspace passes `callsign check`
    const checkResult = await f.cli("check", "--json");
    expect(checkResult.code).toBe(0);
    expect(checkResult.json.ok).toBe(true);

    expect(await client.shutdownAndExit()).toBe(0);
  });
});
