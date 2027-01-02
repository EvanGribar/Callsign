import type { Readable, Writable } from "node:stream";
import { isAbsolute } from "node:path";
import { CODE_PATTERN } from "../ids.js";
import { EXIT } from "../constants.js";

/**
 * A local, read-only Model Context Protocol server over stdio.
 *
 * It adds no dependency and no new analysis: every tool runs the matching read-only
 * `callsign <command> --json` in-process with arguments it builds itself, so the output is
 * the documented CLI JSON, and every project boundary check the CLI has still applies.
 * Nothing here can write, generate, fix or reach the network.
 */

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

type JsonRpcId = number | string | null;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export type CliRunner = (argv: string[], io: { out: (t: string) => void; err: (t: string) => void }) => Promise<number>;

export interface McpServerOptions {
  /** Project root (`--cwd`). */
  cwd: string;
  version: string;
  /** Runs the CLI in-process. */
  runCli: CliRunner;
  input?: Readable;
  output?: Writable;
  stderr?: Writable;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Builds the argv after `--cwd <root> --json --compact`; throws ArgError for bad input. */
  argv: (args: Record<string, unknown>) => string[];
}

class ArgError extends Error {}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const MAX_INPUT_LINE = 1_000_000;

function str(args: Record<string, unknown>, key: string, required = false): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) {
    if (required) throw new ArgError(`"${key}" is required`);
    return undefined;
  }
  if (typeof v !== "string" || v.length === 0 || v.length > 300) throw new ArgError(`"${key}" must be a non-empty string of at most 300 characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(v)) throw new ArgError(`"${key}" must not contain whitespace or control characters`);
  return v;
}

/** Free text such as a search term, symbol or error kind. Spaces are allowed; options and control characters are not. */
function text(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.length === 0 || v.length > 300) throw new ArgError(`"${key}" must be a non-empty string of at most 300 characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new ArgError(`"${key}" must not contain control characters`);
  if (v.startsWith("-")) throw new ArgError(`"${key}" must not start with "-"`);
  return v;
}

/** A project-relative path prefix. No absolute paths, drive letters, `..` segments or options. */
function relPath(args: Record<string, unknown>, key: string): string | undefined {
  const v = text(args, key);
  if (v === undefined) return undefined;
  if (isAbsolute(v) || /^[A-Za-z]:/.test(v) || v.startsWith("\\\\")) throw new ArgError(`"${key}" must be a project-relative path`);
  if (v.split(/[\\/]/).includes("..")) throw new ArgError(`"${key}" must not contain ".."`);
  return v;
}

/** A release name, git revision or manifest path. Never an option, never a revision range or reflog form. */
function ref(args: Record<string, unknown>, key: string, required = false): string | undefined {
  const v = str(args, key, required);
  if (v === undefined) return undefined;
  if (v.startsWith("-")) throw new ArgError(`"${key}" must not start with "-"`);
  if (v.includes("..")) throw new ArgError(`"${key}" must be a single revision or project path without ".."`);
  return v;
}

function int(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ArgError(`"${key}" must be an integer from ${min} to ${max}`);
  return v;
}

function code(v: unknown, key: string): string {
  if (typeof v !== "string" || !CODE_PATTERN.test(v.trim().toUpperCase())) throw new ArgError(`"${key}" must be an error code such as APP-8F29C2A1`);
  return v.trim().toUpperCase();
}

const CODE_PROP = { type: "string", description: "Error code, for example APP-8F29C2A1" };

export const TOOLS: ToolDef[] = [
  {
    name: "callsign_inspect",
    title: "Inspect an error code",
    description:
      "Look up one Callsign error code in the registry: its status, kind, message and current source location (or where it was in an older release). Read-only; same JSON as `callsign inspect <code> --json`.",
    inputSchema: {
      type: "object",
      properties: {
        code: CODE_PROP,
        release: { type: "string", description: "Optional release version or project-relative manifest file to look the code up in" },
      },
      required: ["code"],
      additionalProperties: false,
    },
    argv: (a) => {
      const release = ref(a, "release");
      return ["inspect", code(a.code, "code"), ...(release ? ["--release", release] : [])];
    },
  },
  {
    name: "callsign_context",
    title: "Get context for error codes",
    description:
      "Everything needed to investigate one or more error codes: location, surrounding source, registry history and release. Read-only; same JSON as `callsign context <codes> --json`.",
    inputSchema: {
      type: "object",
      properties: {
        codes: { type: "array", items: CODE_PROP, minItems: 1, maxItems: 10, description: "One to ten error codes" },
        release: { type: "string", description: "Optional release version or project-relative manifest file the failure came from" },
        lines: { type: "integer", minimum: 0, maximum: 50, description: "Lines of source on each side of the location (default 8)" },
      },
      required: ["codes"],
      additionalProperties: false,
    },
    argv: (a) => {
      const codes = a.codes;
      if (!Array.isArray(codes) || codes.length < 1 || codes.length > 10) throw new ArgError('"codes" must be an array of one to ten error codes');
      const release = ref(a, "release");
      const lines = int(a, "lines", 0, 50);
      return [
        "context",
        ...codes.map((c) => code(c, "codes")),
        ...(release ? ["--release", release] : []),
        ...(lines !== undefined ? ["--lines", String(lines)] : []),
      ];
    },
  },
  {
    name: "callsign_check",
    title: "Check the registry (read-only)",
    description:
      "Validate error identifiers and the registry without changing anything. Returns issues with fix hints; never applies fixes. Same JSON as `callsign check --json` (an exit status of 1 means issues were found, not that the tool failed).",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, maxItems: 50, description: "Only report issues in these project-relative files or directories" },
        changed: { type: "string", description: "Only report issues in files changed since this git revision (default HEAD when set to \"HEAD\")" },
        base: { type: "string", description: "Also compare registry history with this git revision, like `check --base`" },
        maxIssues: { type: "integer", minimum: 1, maximum: 500, description: "Maximum issues to return (default 100)" },
      },
      additionalProperties: false,
    },
    argv: (a) => {
      const out = ["check"];
      const changed = ref(a, "changed");
      const base = ref(a, "base");
      if (changed) out.push("--changed", changed);
      if (base) out.push("--base", base);
      out.push("--max-issues", String(int(a, "maxIssues", 1, 500) ?? 100));
      const paths = a.paths;
      if (paths !== undefined) {
        if (!Array.isArray(paths) || paths.length > 50) throw new ArgError('"paths" must be an array of at most 50 project-relative paths');
        const clean = paths.map((p) => {
          if (typeof p !== "string" || p.length === 0 || p.length > 300 || p.includes("\0")) throw new ArgError('"paths" entries must be non-empty strings');
          if (isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.startsWith("-")) throw new ArgError(`"paths" entries must be project-relative: ${p.slice(0, 80)}`);
          return p;
        });
        if (clean.length > 0) out.push("--", ...clean);
      }
      return out;
    },
  },
  {
    name: "callsign_diff",
    title: "Diff error codes between two points",
    description:
      "Show error codes added, retired, relocated or modified between two release manifests, git revisions or the working tree (\"current\"). Read-only; same JSON as `callsign diff <from> [to] --json`.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Release manifest (file or version), git revision, or \"current\"" },
        to: { type: "string", description: "Same choices as from; defaults to \"current\"" },
      },
      required: ["from"],
      additionalProperties: false,
    },
    argv: (a) => {
      const to = ref(a, "to");
      return ["diff", ref(a, "from", true)!, ...(to ? [to] : [])];
    },
  },
  {
    name: "callsign_list",
    title: "List registered error codes",
    description:
      "List registered Callsign error codes, optionally filtered by status, file prefix, search text, symbol, kind or limit. Read-only; same JSON as `callsign list --json`.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "retired"], description: "Only entries with this status" },
        file: { type: "string", description: "Only entries whose project-relative file starts with this path" },
        search: { type: "string", description: "Case-insensitive text to match in code, file, symbol, kind or message" },
        symbol: { type: "string", description: "Case-insensitive text to match in the enclosing symbol" },
        kind: { type: "string", description: "Exact case-insensitive error kind" },
        limit: { type: "integer", minimum: 1, description: "Maximum number of entries to return" },
      },
      additionalProperties: false,
    },
    argv: (a) => {
      const status = a.status;
      if (status !== undefined && status !== null && status !== "active" && status !== "retired") {
        throw new ArgError('"status" must be "active" or "retired"');
      }
      const file = relPath(a, "file");
      const search = text(a, "search");
      const symbol = text(a, "symbol");
      const kind = text(a, "kind");
      const limitValue = a.limit;
      if (limitValue !== undefined && limitValue !== null && (typeof limitValue !== "number" || !Number.isSafeInteger(limitValue) || limitValue < 1)) {
        throw new ArgError('"limit" must be a positive integer');
      }
      const limit = limitValue as number | null | undefined;
      return [
        "list",
        ...(status ? ["--status", status] : []),
        ...(file !== undefined ? ["--file", file] : []),
        ...(search !== undefined ? ["--search", search] : []),
        ...(symbol !== undefined ? ["--symbol", symbol] : []),
        ...(kind !== undefined ? ["--kind", kind] : []),
        ...(limit !== undefined ? ["--limit", String(limit)] : []),
      ];
    },
  },
];

const toolsByName = new Map(TOOLS.map((t) => [t.name, t]));

class McpServer {
  private buffer = "";
  private queue: Promise<void> = Promise.resolve();
  private exitResolve: ((code: number) => void) | null = null;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly stderr: Writable;

  constructor(private readonly options: McpServerOptions) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
  }

  run(): Promise<number> {
    return new Promise<number>((resolve) => {
      this.exitResolve = resolve;
      this.input.setEncoding?.("utf8");
      this.input.on("data", (chunk: string | Buffer) => this.onData(typeof chunk === "string" ? chunk : chunk.toString("utf8")));
      this.input.on("end", () => {
        // Finish queued work first so a client that closes stdin right after its last request still gets the answer.
        void this.queue.then(() => this.exitResolve?.(EXIT.ok));
      });
      // The client stopped reading: nothing can be answered any more.
      this.output.on("error", () => {
        this.input.destroy();
        resolve(EXIT.ok);
      });
      this.input.on("error", (err: Error) => this.log(`input error: ${err.message}`));
    });
  }

  private log(msg: string): void {
    this.stderr.write(`[callsign mcp] ${msg}\n`);
  }

  private send(msg: object): void {
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  private reply(id: JsonRpcId, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  private fail(id: JsonRpcId, code: number, message: string): void {
    this.send({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) this.enqueue(line);
    }
    if (this.buffer.length > MAX_INPUT_LINE) {
      this.buffer = "";
      this.fail(null, -32600, "Request too large");
    }
  }

  private enqueue(line: string): void {
    this.queue = this.queue.then(() => this.handleLine(line)).catch((err) => this.log(`unhandled error: ${(err as Error).message}`));
  }

  private async handleLine(line: string): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.fail(null, -32700, "Parse error");
      return;
    }
    if (typeof msg !== "object" || msg === null || Array.isArray(msg) || typeof (msg as JsonRpcRequest).method !== "string") {
      // Responses to requests we never send, and batches (removed from the protocol), are ignored or refused.
      if (Array.isArray(msg)) this.fail(null, -32600, "Batch requests are not supported");
      return;
    }
    const req = msg as JsonRpcRequest;
    const isRequest = req.id !== undefined && req.id !== null;
    try {
      const result = await this.dispatch(req);
      if (isRequest) this.reply(req.id!, result);
    } catch (err) {
      if (!isRequest) return;
      const e = err as { rpcCode?: number; message: string };
      this.fail(req.id!, e.rpcCode ?? -32603, e.message);
    }
  }

  private async dispatch(req: JsonRpcRequest): Promise<unknown> {
    const params = (req.params ?? {}) as Record<string, unknown>;
    switch (req.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = (SUPPORTED_PROTOCOLS as readonly string[]).includes(asked) ? asked : SUPPORTED_PROTOCOLS[0];
        return {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "callsign", title: "Callsign", version: this.options.version },
          instructions:
            "Read-only lookups into this project's Callsign error-code registry. Use callsign_context or callsign_inspect when you see a code like APP-8F29C2A1. Nothing here changes files.",
        };
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return undefined;
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, ...READ_ONLY } })),
        };
      case "tools/call":
        return this.callTool(params);
      default:
        throw Object.assign(new Error(`Method not found: ${req.method}`), { rpcCode: -32601 });
    }
  }

  private async callTool(params: Record<string, unknown>): Promise<unknown> {
    const tool = typeof params.name === "string" ? toolsByName.get(params.name) : undefined;
    if (!tool) throw Object.assign(new Error(`Unknown tool: ${String(params.name).slice(0, 80)}`), { rpcCode: -32602 });
    const args = params.arguments ?? {};
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw Object.assign(new Error("arguments must be an object"), { rpcCode: -32602 });
    }
    const allowed = Object.keys((tool.inputSchema.properties ?? {}) as object);
    const extra = Object.keys(args).find((k) => !allowed.includes(k));
    if (extra !== undefined) return toolError(`Unknown argument "${extra.slice(0, 40)}"`);
    let argv: string[];
    try {
      argv = tool.argv(args as Record<string, unknown>);
    } catch (err) {
      if (err instanceof ArgError) return toolError(err.message);
      throw err;
    }
    let out = "";
    let errText = "";
    const status = await this.options.runCli(["--cwd", this.options.cwd, "--json", "--compact", ...argv], {
      out: (t) => (out += t),
      err: (t) => (errText += t),
    });
    const text = out.trim() || errText.trim() || "(no output)";
    let structured: unknown;
    try {
      structured = JSON.parse(text);
    } catch {
      structured = undefined;
    }
    // Exit 1 (for check) means issues were found: a valid answer. Only exit 2 is a failed call.
    const isError = status !== EXIT.ok && status !== EXIT.failed;
    const objectResult = typeof structured === "object" && structured !== null && !Array.isArray(structured);
    return {
      content: [{ type: "text", text }],
      ...(objectResult ? { structuredContent: structured } : {}),
      ...(isError ? { isError: true } : {}),
    };
  }
}

function toolError(message: string): { content: { type: "text"; text: string }[]; isError: true } {
  return { content: [{ type: "text", text: message }], isError: true };
}

export async function startMcpServer(options: McpServerOptions): Promise<number> {
  return new McpServer(options).run();
}
