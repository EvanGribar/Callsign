import type { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------- LSP types

export type JsonRpcId = number | string | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export const ErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  ServerNotInitialized: -32002,
} as const;

export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface Location {
  uri: string;
  range: Range;
}

export interface TextEdit {
  range: Range;
  newText: string;
}

export interface OptionalVersionedTextDocumentIdentifier {
  uri: string;
  version: number | null;
}

export interface TextDocumentEdit {
  textDocument: OptionalVersionedTextDocumentIdentifier;
  edits: TextEdit[];
}

export interface CreateFile {
  kind: "create";
  uri: string;
  options?: { overwrite?: boolean; ignoreIfExists?: boolean };
}

export interface WorkspaceEdit {
  changes?: Record<string, TextEdit[]>;
  documentChanges?: (TextDocumentEdit | CreateFile)[];
}

export const DiagnosticSeverity = {
  Error: 1,
  Warning: 2,
  Information: 3,
  Hint: 4,
} as const;

export type DiagnosticSeverityValue = (typeof DiagnosticSeverity)[keyof typeof DiagnosticSeverity];

export interface Diagnostic {
  range: Range;
  severity: DiagnosticSeverityValue;
  code: string;
  source: "callsign";
  message: string;
}

export interface MarkupContent {
  kind: "markdown" | "plaintext";
  value: string;
}

export interface Hover {
  contents: MarkupContent;
  range?: Range;
}

export interface CodeAction {
  title: string;
  kind: string;
  diagnostics?: Diagnostic[];
  isPreferred?: boolean;
  edit?: WorkspaceEdit;
}

export interface InitializeParams {
  processId?: number | null;
  rootPath?: string | null;
  rootUri?: string | null;
  workspaceFolders?: { uri: string; name: string }[] | null;
  capabilities?: {
    workspace?: {
      workspaceEdit?: {
        documentChanges?: boolean;
        resourceOperations?: string[];
      };
      didChangeWatchedFiles?: {
        dynamicRegistration?: boolean;
      };
    };
  };
}

export interface DidOpenTextDocumentParams {
  textDocument: {
    uri: string;
    languageId: string;
    version: number;
    text: string;
  };
}

export interface DidChangeTextDocumentParams {
  textDocument: {
    uri: string;
    version: number;
  };
  contentChanges: { text: string; range?: Range }[];
}

export interface DidSaveTextDocumentParams {
  textDocument: { uri: string };
  text?: string;
}

export interface DidCloseTextDocumentParams {
  textDocument: { uri: string };
}

export interface TextDocumentPositionParams {
  textDocument: { uri: string };
  position: Position;
}

export interface CodeActionParams {
  textDocument: { uri: string };
  range: Range;
  context: {
    diagnostics: Diagnostic[];
    only?: string[];
  };
}

export interface DidChangeWatchedFilesParams {
  changes: { uri: string; type: number }[];
}

// ---------------------------------------------------------------- URI helpers

export function uriToPath(uri: string): string | null {
  try {
    if (!uri.startsWith("file:")) return null;
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

export function pathToUri(absPath: string): string {
  return pathToFileURL(absPath).href;
}

// ---------------------------------------------------------------- LineIndex

/**
 * Maps JS string offsets (UTF-16 code units, matching Babel AST offsets and LSP positions)
 * to 0-based LSP `{ line, character }` coordinates.
 */
export class LineIndex {
  private readonly starts: number[];
  readonly length: number;

  constructor(private readonly text: string) {
    this.length = text.length;
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) starts.push(i + 1);
    }
    this.starts = starts;
  }

  positionAt(offset: number): Position {
    const clamped = Math.max(0, Math.min(offset, this.length));
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid]! <= clamped) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo, character: clamped - this.starts[lo]! };
  }

  offsetAt(pos: Position): number {
    if (pos.line < 0) return 0;
    if (pos.line >= this.starts.length) return this.length;
    const lineStart = this.starts[pos.line]!;
    const nextStart = pos.line + 1 < this.starts.length ? this.starts[pos.line + 1]! : this.length;
    let lineEnd = nextStart;
    if (lineEnd > lineStart && this.text.charCodeAt(lineEnd - 1) === 10) lineEnd--;
    if (lineEnd > lineStart && this.text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    return Math.max(lineStart, Math.min(lineStart + pos.character, lineEnd));
  }

  rangeAt(start: number, end: number): Range {
    return { start: this.positionAt(start), end: this.positionAt(end) };
  }

  /** Range for a 1-based line and optional 1-based column + span length. */
  lineRange(line1Based: number, col1Based?: number, spanLength?: number): Range {
    const line = Math.max(0, Math.min(line1Based - 1, this.starts.length - 1));
    const lineStart = this.starts[line]!;
    const nextStart = line + 1 < this.starts.length ? this.starts[line + 1]! : this.length;
    let lineEnd = nextStart;
    if (lineEnd > lineStart && this.text.charCodeAt(lineEnd - 1) === 10) lineEnd--;
    if (lineEnd > lineStart && this.text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    const lineLen = lineEnd - lineStart;
    const startChar = col1Based !== undefined ? Math.max(0, Math.min(col1Based - 1, lineLen)) : 0;
    const endChar = spanLength !== undefined ? Math.min(startChar + spanLength, lineLen) : lineLen;
    return {
      start: { line, character: startChar },
      end: { line, character: Math.max(startChar, endChar) },
    };
  }

  fullRange(): Range {
    return { start: { line: 0, character: 0 }, end: this.positionAt(this.length) };
  }
}

export function rangesOverlap(a: Range, b: Range): boolean {
  if (a.end.line < b.start.line || b.end.line < a.start.line) return false;
  if (a.end.line === b.start.line && a.end.character < b.start.character) return false;
  if (b.end.line === a.start.line && b.end.character < a.start.character) return false;
  return true;
}

// ---------------------------------------------------------------- Transport

const HEADER_DELIMITER = Buffer.from("\r\n\r\n");

export class LspTransport {
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private readonly handleData: (chunk: Buffer | string) => void;
  private readonly handleEnd: () => void;
  private readonly handleError: (err: Error) => void;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly onMessage: (msg: JsonRpcMessage) => void,
    private readonly onError: (err: Error) => void,
    private readonly onClose: () => void,
  ) {
    this.handleData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      this.buffer = this.buffer.length === 0 ? buf : Buffer.concat([this.buffer, buf]);
      this.drain();
    };
    this.handleEnd = () => {
      if (!this.closed) {
        this.closed = true;
        this.onClose();
      }
    };
    this.handleError = (err: Error) => this.onError(err);

    this.input.on("data", this.handleData);
    this.input.on("end", this.handleEnd);
    this.input.on("error", this.handleError);
    // The client stopped reading: nothing can be answered any more.
    this.output.on("error", () => {
      if (!this.closed) this.onClose();
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.input.off("data", this.handleData);
    this.input.off("end", this.handleEnd);
    this.input.off("error", this.handleError);
    this.input.pause();
    (this.input as { unref?: () => void }).unref?.();
    this.input.destroy();
  }

  private drain(): void {
    for (;;) {
      const headerEnd = this.buffer.indexOf(HEADER_DELIMITER);
      if (headerEnd < 0) return;
      const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
      let contentLength = -1;
      for (const line of headerText.split("\r\n")) {
        const match = /^Content-Length:\s*(\d+)$/i.exec(line.trim());
        if (match) contentLength = Number.parseInt(match[1]!, 10);
      }
      const bodyStart = headerEnd + HEADER_DELIMITER.length;
      if (contentLength < 0 || !Number.isFinite(contentLength)) {
        // Discard malformed header block to resync.
        this.buffer = this.buffer.subarray(bodyStart);
        this.onError(new Error("Missing or invalid Content-Length header"));
        continue;
      }
      if (this.buffer.length < bodyStart + contentLength) return;
      const bodyBuf = this.buffer.subarray(bodyStart, bodyStart + contentLength);
      this.buffer = this.buffer.subarray(bodyStart + contentLength);
      try {
        const parsed = JSON.parse(bodyBuf.toString("utf8")) as JsonRpcMessage;
        this.onMessage(parsed);
      } catch (err) {
        this.onError(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  send(msg: JsonRpcResponse | JsonRpcNotification | JsonRpcRequest): void {
    if (this.closed) return;
    const payload = Buffer.from(JSON.stringify(msg), "utf8");
    const header = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, "ascii");
    this.output.write(Buffer.concat([header, payload]));
  }
}
