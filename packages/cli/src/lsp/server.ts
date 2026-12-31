import { existsSync, readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { CONFIG_FILE } from "../config.js";
import { computeCodeActions, type ClientEditCapabilities } from "./actions.js";
import { diagnoseFile } from "./diagnostics.js";
import { computeDefinition, computeHover } from "./lookup.js";
import {
  ErrorCodes,
  LspTransport,
  uriToPath,
  type CodeActionParams,
  type DidChangeTextDocumentParams,
  type DidChangeWatchedFilesParams,
  type DidCloseTextDocumentParams,
  type DidOpenTextDocumentParams,
  type DidSaveTextDocumentParams,
  type InitializeParams,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type TextDocumentPositionParams,
} from "./protocol.js";
import { LspWorkspace, type ProjectState } from "./workspace.js";

export interface LspServerOptions {
  /** Workspace/project root from `--cwd` (or default `.`). */
  cwd: string;
  /** Whether `--cwd` was explicitly passed on the CLI (takes precedence over LSP `rootUri`). */
  explicitCwd?: boolean;
  /** CLI version string reported in `serverInfo`. */
  version: string;
  /** Debounce delay in ms for `textDocument/didChange` diagnostics (default: 80). */
  debounceMs?: number;
  input?: Readable;
  output?: Writable;
  stderr?: Writable;
}

class LspServer {
  private readonly transport: LspTransport;
  private readonly workspace: LspWorkspace;
  private readonly debounceMs: number;
  private readonly stderr: Writable;
  private readonly changeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private initialized = false;
  private shutdownRequested = false;
  private exitResolve: ((code: number) => void) | null = null;
  private clientEditCaps: ClientEditCapabilities = { documentChanges: false, createResource: false };
  private supportsDynamicWatchers = false;
  private nextRequestId = 1;
  private messageQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: LspServerOptions) {
    this.debounceMs = options.debounceMs ?? 80;
    this.stderr = options.stderr ?? process.stderr;
    this.workspace = new LspWorkspace(
      (msg) => this.log(msg),
      (project) => this.republishProjectOpenDocs(project),
    );
    this.transport = new LspTransport(
      options.input ?? process.stdin,
      options.output ?? process.stdout,
      (msg) => {
        this.messageQueue = this.messageQueue
          .then(() => this.handleMessage(msg))
          .catch((err) => this.log(`Unhandled error: ${(err as Error).message}`));
      },
      (err) => this.log(`Transport error: ${err.message}`),
      () => this.finish(this.shutdownRequested ? 0 : 1),
    );
  }

  run(): Promise<number> {
    return new Promise<number>((resolve) => {
      this.exitResolve = resolve;
    });
  }

  private finish(exitCode: number): void {
    for (const timer of this.changeTimers.values()) clearTimeout(timer);
    this.changeTimers.clear();
    this.workspace.dispose();
    this.transport.close();
    const resolve = this.exitResolve;
    this.exitResolve = null;
    if (resolve) resolve(exitCode);
  }

  private log(message: string): void {
    if (this.initialized && !this.shutdownRequested) {
      this.transport.send({
        jsonrpc: "2.0",
        method: "window/logMessage",
        params: { type: 3, message: `[callsign-lsp] ${message}` },
      });
    } else {
      this.stderr.write(`[callsign-lsp] ${message}\n`);
    }
  }

  private async handleMessage(msg: JsonRpcMessage): Promise<void> {
    if (!("method" in msg)) return; // Response to a server-initiated request (e.g. client/registerCapability).
    if ("id" in msg) {
      await this.handleRequest(msg);
    } else {
      await this.handleNotification(msg);
    }
  }

  private async handleRequest(req: JsonRpcRequest): Promise<void> {
    const reply = (result: unknown) => this.transport.send({ jsonrpc: "2.0", id: req.id, result });
    const fail = (code: number, message: string) =>
      this.transport.send({ jsonrpc: "2.0", id: req.id, error: { code, message } });

    if (req.method === "initialize") {
      try {
        const params = (req.params ?? {}) as InitializeParams;
        const wsEdit = params.capabilities?.workspace?.workspaceEdit;
        this.clientEditCaps = {
          documentChanges: Boolean(wsEdit?.documentChanges),
          createResource: Boolean(wsEdit?.resourceOperations?.includes("create")),
        };
        this.supportsDynamicWatchers = Boolean(params.capabilities?.workspace?.didChangeWatchedFiles?.dynamicRegistration);

        const targetRoot = this.resolveWorkspaceRoot(params);
        await this.workspace.initialize(targetRoot);
        this.initialized = true;

        reply({
          capabilities: {
            textDocumentSync: {
              openClose: true,
              change: 1, // Full document sync
              save: { includeText: true },
            },
            codeActionProvider: {
              codeActionKinds: ["quickfix", "source.fixAll", "source.fixAll.callsign"],
            },
            hoverProvider: true,
            definitionProvider: true,
          },
          serverInfo: {
            name: "callsign",
            version: this.options.version,
          },
        });
      } catch (err) {
        fail(ErrorCodes.InternalError, (err as Error).message);
      }
      return;
    }

    if (!this.initialized) {
      fail(ErrorCodes.ServerNotInitialized, "Server is not initialized");
      return;
    }

    if (req.method === "shutdown") {
      this.shutdownRequested = true;
      for (const timer of this.changeTimers.values()) clearTimeout(timer);
      this.changeTimers.clear();
      this.workspace.dispose();
      reply(null);
      return;
    }

    try {
      switch (req.method) {
        case "textDocument/codeAction": {
          const params = req.params as CodeActionParams;
          const resolved = this.workspace.resolveUri(params.textDocument.uri);
          if (!resolved) {
            reply([]);
            return;
          }
          const open = resolved.project.openDocs.get(resolved.relPath);
          const text = open?.text ?? this.workspace.readSource(resolved.project, resolved.relPath);
          if (text === null) {
            reply([]);
            return;
          }
          // Ensure scan is up to date if a debounced change is pending.
          if (this.changeTimers.has(params.textDocument.uri)) {
            this.flushPendingChange(params.textDocument.uri, resolved.project, resolved.relPath, text);
          }
          const actions = computeCodeActions(
            resolved.project,
            resolved.relPath,
            params.textDocument.uri,
            open?.version ?? null,
            text,
            params,
            this.clientEditCaps,
          );
          reply(actions);
          return;
        }

        case "textDocument/hover": {
          const params = req.params as TextDocumentPositionParams;
          const resolved = this.workspace.resolveUri(params.textDocument.uri);
          if (!resolved) {
            reply(null);
            return;
          }
          const text = this.workspace.readSource(resolved.project, resolved.relPath);
          if (text === null) {
            reply(null);
            return;
          }
          const hover = await computeHover(this.workspace, resolved.project, resolved.relPath, text, params.position);
          reply(hover);
          return;
        }

        case "textDocument/definition": {
          const params = req.params as TextDocumentPositionParams;
          const resolved = this.workspace.resolveUri(params.textDocument.uri);
          if (!resolved) {
            reply(null);
            return;
          }
          const text = this.workspace.readSource(resolved.project, resolved.relPath);
          if (text === null) {
            reply(null);
            return;
          }
          const location = await computeDefinition(this.workspace, resolved.project, resolved.relPath, text, params.position);
          reply(location);
          return;
        }

        default:
          fail(ErrorCodes.MethodNotFound, `Method not found: ${req.method}`);
      }
    } catch (err) {
      fail(ErrorCodes.InternalError, (err as Error).message);
    }
  }

  private async handleNotification(note: JsonRpcNotification): Promise<void> {
    if (note.method === "exit") {
      this.finish(this.shutdownRequested ? 0 : 1);
      return;
    }

    if (!this.initialized) return;

    switch (note.method) {
      case "initialized": {
        if (this.supportsDynamicWatchers) {
          this.registerWatchedFiles();
        }
        return;
      }

      case "textDocument/didOpen": {
        const { textDocument } = note.params as DidOpenTextDocumentParams;
        const resolved = this.workspace.resolveUri(textDocument.uri);
        if (!resolved || !this.workspace.isAnalyzableFile(resolved.project, resolved.relPath)) return;
        resolved.project.openDocs.set(resolved.relPath, {
          uri: textDocument.uri,
          relPath: resolved.relPath,
          version: textDocument.version,
          text: textDocument.text,
        });
        this.diagnoseAndPublish(resolved.project, resolved.relPath, textDocument.uri, textDocument.text);
        return;
      }

      case "textDocument/didChange": {
        const { textDocument, contentChanges } = note.params as DidChangeTextDocumentParams;
        const resolved = this.workspace.resolveUri(textDocument.uri);
        if (!resolved || !this.workspace.isAnalyzableFile(resolved.project, resolved.relPath)) return;
        const latest = contentChanges[contentChanges.length - 1];
        if (!latest) return;
        resolved.project.openDocs.set(resolved.relPath, {
          uri: textDocument.uri,
          relPath: resolved.relPath,
          version: textDocument.version,
          text: latest.text,
        });
        const prev = this.changeTimers.get(textDocument.uri);
        if (prev) clearTimeout(prev);
        this.changeTimers.set(
          textDocument.uri,
          setTimeout(() => {
            this.changeTimers.delete(textDocument.uri);
            const current = resolved.project.openDocs.get(resolved.relPath);
            if (!current) return;
            this.diagnoseAndPublish(resolved.project, resolved.relPath, current.uri, current.text);
          }, this.debounceMs),
        );
        return;
      }

      case "textDocument/didSave": {
        const { textDocument, text } = note.params as DidSaveTextDocumentParams;
        const resolved = this.workspace.resolveUri(textDocument.uri);
        if (!resolved || !this.workspace.isAnalyzableFile(resolved.project, resolved.relPath)) return;
        const prev = this.changeTimers.get(textDocument.uri);
        if (prev) {
          clearTimeout(prev);
          this.changeTimers.delete(textDocument.uri);
        }
        const docText = text ?? resolved.project.openDocs.get(resolved.relPath)?.text ?? this.workspace.readSource(resolved.project, resolved.relPath);
        if (docText === null) return;
        const open = resolved.project.openDocs.get(resolved.relPath);
        if (open) open.text = docText;
        this.diagnoseAndPublish(resolved.project, resolved.relPath, textDocument.uri, docText);
        return;
      }

      case "textDocument/didClose": {
        const { textDocument } = note.params as DidCloseTextDocumentParams;
        const prev = this.changeTimers.get(textDocument.uri);
        if (prev) {
          clearTimeout(prev);
          this.changeTimers.delete(textDocument.uri);
        }
        const resolved = this.workspace.resolveUri(textDocument.uri);
        if (!resolved) return;
        const { project, relPath, absPath } = resolved;
        project.openDocs.delete(relPath);
        let touchedCodes: Set<string> | undefined;
        // Re-sync cached scan from disk if file exists, else remove it.
        if (existsSync(absPath)) {
          try {
            const diskText = readFileSync(absPath, "utf8");
            const result = diagnoseFile(project, relPath, diskText);
            touchedCodes = result.touchedCodes;
            if (!result.fileScan) project.fileScans.delete(relPath);
          } catch {
            // Keep prior state on read error.
          }
        } else {
          touchedCodes = new Set();
          for (const site of project.fileScans.get(relPath)?.sites ?? []) {
            if (site.code) touchedCodes.add(site.code);
          }
          project.fileScans.delete(relPath);
          project.fileProblems.delete(relPath);
        }
        this.publishDiagnostics(textDocument.uri, []);
        if (touchedCodes) this.publishRelatedDiagnostics(project, relPath, touchedCodes);
        return;
      }

      case "workspace/didChangeWatchedFiles": {
        const params = note.params as DidChangeWatchedFilesParams;
        const uris = (params?.changes ?? []).map((c) => c.uri);
        await this.workspace.handleWatchedFileChanges(uris);
        return;
      }
    }
  }

  private flushPendingChange(uri: string, project: ProjectState, relPath: string, text: string): void {
    const timer = this.changeTimers.get(uri);
    if (timer) {
      clearTimeout(timer);
      this.changeTimers.delete(uri);
    }
    this.diagnoseAndPublish(project, relPath, uri, text);
  }

  private diagnoseAndPublish(project: ProjectState, relPath: string, uri: string, text: string): void {
    const { diagnostics, touchedCodes } = diagnoseFile(project, relPath, text);
    this.publishDiagnostics(uri, diagnostics);
    this.publishRelatedDiagnostics(project, relPath, touchedCodes);
  }

  private publishRelatedDiagnostics(project: ProjectState, relPath: string, touchedCodes: Set<string>): void {
    // Refresh any other open documents in the same project that mention a touched code (for live cross-file duplicates).
    if (touchedCodes.size > 0) {
      for (const [otherRel, otherDoc] of project.openDocs) {
        if (otherRel === relPath) continue;
        const otherScan = project.fileScans.get(otherRel);
        if (!otherScan) continue;
        if (otherScan.sites.some((s) => s.code !== null && touchedCodes.has(s.code))) {
          const otherRes = diagnoseFile(project, otherRel, otherDoc.text);
          this.publishDiagnostics(otherDoc.uri, otherRes.diagnostics);
        }
      }
    }
  }

  private republishProjectOpenDocs(project: ProjectState): void {
    for (const [relPath, doc] of project.openDocs) {
      const { diagnostics } = diagnoseFile(project, relPath, doc.text);
      this.publishDiagnostics(doc.uri, diagnostics);
    }
  }

  private publishDiagnostics(uri: string, diagnostics: unknown[]): void {
    this.transport.send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri, diagnostics },
    });
  }

  private registerWatchedFiles(): void {
    const watchers: { globPattern: string }[] = [
      { globPattern: `**/${CONFIG_FILE}` },
      { globPattern: "**/.callsign/errors.json" },
      { globPattern: "**/.callsign/baseline.json" },
    ];
    for (const project of this.workspace.projects) {
      const reg = project.loaded.config.registry.replace(/\\/g, "/");
      const base = project.loaded.config.baseline.replace(/\\/g, "/");
      if (reg !== ".callsign/errors.json") watchers.push({ globPattern: `**/${reg}` });
      if (base !== ".callsign/baseline.json") watchers.push({ globPattern: `**/${base}` });
    }
    this.transport.send({
      jsonrpc: "2.0",
      id: this.nextRequestId++,
      method: "client/registerCapability",
      params: {
        registrations: [
          {
            id: "callsign-file-watchers",
            method: "workspace/didChangeWatchedFiles",
            registerOptions: { watchers },
          },
        ],
      },
    });
  }

  private resolveWorkspaceRoot(params: InitializeParams): string {
    if (this.options.explicitCwd) return this.options.cwd;
    const folderUri = params.workspaceFolders?.[0]?.uri ?? params.rootUri;
    if (folderUri) {
      const fromUri = uriToPath(folderUri);
      if (fromUri) return fromUri;
    }
    if (params.rootPath) return params.rootPath;
    return this.options.cwd;
  }
}

export async function startLspServer(options: LspServerOptions): Promise<number> {
  const server = new LspServer(options);
  return server.run();
}
