import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { baselinePath, readBaseline, type Baseline } from "../baseline.js";
import { isInsideRoot, isSymlink } from "../boundary.js";
import { CONFIG_FILE, loadConfig, type LoadedConfig } from "../config.js";
import { readRegistry, registryPath, type Registry } from "../registry.js";
import { scanProject, type FileScan, type ScanResult } from "../scan.js";
import { toPosix } from "../util.js";
import { loadProjects } from "../workspace-run.js";
import { clearWorkspaceCache, listProjects } from "../workspaces.js";
import { languageOf } from "../languages/catalog.js";
import { uriToPath } from "./protocol.js";

export interface OpenDocument {
  uri: string;
  relPath: string;
  version: number;
  text: string;
}

export interface ProjectState {
  /** Relative to workspace root ("." for single project). */
  dir: string;
  loaded: LoadedConfig;
  scan: ScanResult;
  fileScans: Map<string, FileScan>;
  fileProblems: Map<string, string>;
  registry: Registry | null;
  baseline: Baseline | null;
  openDocs: Map<string, OpenDocument>;
}

const JS_TS_EXT = /\.(?:[cm]?[jt]sx?)$/;

export class LspWorkspace {
  projects: ProjectState[] = [];
  private workspaceRoot: string | null = null;
  private watchers: FSWatcher[] = [];
  private watchTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly onLog: (message: string) => void,
    private readonly onProjectReloaded: (project: ProjectState) => void,
  ) {}

  async initialize(workspaceRoot: string): Promise<void> {
    this.disposeWatchers();
    this.workspaceRoot = resolve(workspaceRoot);
    clearWorkspaceCache();
    const discovered = listProjects(this.workspaceRoot);
    const configs: { dir: string; loaded: LoadedConfig }[] = [];

    if (discovered) {
      try {
        for (const p of loadProjects(discovered)) {
          configs.push({ dir: p.dir, loaded: p.loaded });
        }
      } catch (err) {
        this.onLog(`Failed to load workspace projects: ${(err as Error).message}`);
      }
    } else {
      try {
        configs.push({ dir: ".", loaded: loadConfig(this.workspaceRoot) });
      } catch (err) {
        this.onLog(`Failed to load ${CONFIG_FILE} in ${this.workspaceRoot}: ${(err as Error).message}`);
      }
    }

    const nextProjects: ProjectState[] = [];
    for (const { dir, loaded } of configs) {
      const state = await this.buildProjectState(dir, loaded);
      nextProjects.push(state);
    }
    this.projects = nextProjects;
    this.startWatchers();
  }

  private async buildProjectState(
    dir: string,
    loaded: LoadedConfig,
    openDocs = new Map<string, OpenDocument>(),
  ): Promise<ProjectState> {
    const scan = await scanProject(loaded, { includeSource: true });
    const fileScans = new Map<string, FileScan>();
    for (const fs of scan.files) fileScans.set(fs.file, fs);
    const fileProblems = new Map<string, string>();
    for (const p of scan.problems) fileProblems.set(p.file, p.message);

    const state: ProjectState = {
      dir,
      loaded,
      scan,
      fileScans,
      fileProblems,
      registry: this.safeReadRegistry(loaded),
      baseline: this.safeReadBaseline(loaded),
      openDocs,
    };
    return state;
  }

  private safeReadRegistry(loaded: LoadedConfig): Registry | null {
    try {
      return readRegistry(registryPath(loaded.root, loaded.config.registry)).registry;
    } catch (err) {
      this.onLog(`Registry unreadable (${loaded.config.registry}): ${(err as Error).message}`);
      return null;
    }
  }

  private safeReadBaseline(loaded: LoadedConfig): Baseline | null {
    if (loaded.config.enforcement !== "baseline") return null;
    try {
      return readBaseline(baselinePath(loaded));
    } catch (err) {
      this.onLog(`Baseline unreadable (${loaded.config.baseline}): ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Resolve an LSP document URI to its owning project and project-relative POSIX path.
   * Rejects any URI outside the configured project root(s) or pointing through a symlink.
   */
  resolveUri(uri: string): { project: ProjectState; relPath: string; absPath: string } | null {
    const absPath = uriToPath(uri);
    if (!absPath) return null;
    if (isSymlink(absPath)) return null;

    // Choose the deepest matching project root (handles monorepos where root + packages both have configs).
    let match: ProjectState | null = null;
    for (const project of this.projects) {
      if (!isInsideRoot(project.loaded.root, absPath)) continue;
      if (!match || project.loaded.root.length > match.loaded.root.length) {
        match = project;
      }
    }
    if (!match) return null;
    const relPath = toPosix(relative(match.loaded.root, absPath));
    if (!relPath || relPath === "." || relPath.startsWith("..")) return null;
    return { project: match, relPath, absPath };
  }

  /** True if `relPath` is a source file that Callsign should analyze for `project`. */
  isAnalyzableFile(project: ProjectState, relPath: string): boolean {
    if (project.fileScans.has(relPath)) return true;
    const parts = relPath.split("/");
    if (parts.some((p) => p === ".git" || p === "node_modules" || p === ".callsign")) return false;
    return JS_TS_EXT.test(relPath) || languageOf(relPath) !== null;
  }

  /** Find the project that owns `code` (checking `preferred` first, then by namespace prefix). */
  findProjectForCode(code: string, preferred?: ProjectState): ProjectState | null {
    if (preferred && code.startsWith(`${preferred.loaded.config.namespace}-`)) {
      if (preferred.registry?.errors[code] !== undefined) return preferred;
    }
    const matching = this.projects.filter((p) => code.startsWith(`${p.loaded.config.namespace}-`));
    if (matching.length === 0) return preferred ?? null;
    if (matching.length === 1) return matching[0]!;
    return matching.find((p) => p.registry?.errors[code] !== undefined) ?? preferred ?? matching[0]!;
  }

  /** Read the current source text of a file (open buffer first, else disk). */
  readSource(project: ProjectState, relPath: string): string | null {
    const open = project.openDocs.get(relPath);
    if (open) return open.text;
    const cached = project.fileScans.get(relPath);
    if (cached && cached.source.length > 0) return cached.source;
    const abs = join(project.loaded.root, relPath);
    if (!isInsideRoot(project.loaded.root, abs) || isSymlink(abs) || !existsSync(abs)) return null;
    try {
      return readFileSync(abs, "utf8");
    } catch {
      return null;
    }
  }

  reloadRegistry(project: ProjectState): void {
    project.registry = this.safeReadRegistry(project.loaded);
    this.onProjectReloaded(project);
  }

  reloadBaseline(project: ProjectState): void {
    project.baseline = this.safeReadBaseline(project.loaded);
    this.onProjectReloaded(project);
  }

  async reloadConfig(project: ProjectState): Promise<void> {
    try {
      const loaded = loadConfig(project.loaded.root);
      const rebuilt = await this.buildProjectState(project.dir, loaded, project.openDocs);
      const idx = this.projects.indexOf(project);
      if (idx >= 0) this.projects[idx] = rebuilt;
      this.restartWatchers();
      this.onProjectReloaded(rebuilt);
    } catch (err) {
      this.onLog(`Config reload failed for ${project.dir}: ${(err as Error).message}`);
    }
  }

  /** Handle LSP `workspace/didChangeWatchedFiles` notifications. */
  async handleWatchedFileChanges(uris: string[]): Promise<void> {
    for (const uri of uris) {
      const absPath = uriToPath(uri);
      if (!absPath) continue;
      const resolved = resolve(absPath);
      for (const project of [...this.projects]) {
        const cfgAbs = resolve(project.loaded.root, CONFIG_FILE);
        const regAbs = resolve(registryPath(project.loaded.root, project.loaded.config.registry));
        const baseAbs = resolve(baselinePath(project.loaded));
        if (resolved === cfgAbs) {
          await this.reloadConfig(project);
        } else if (resolved === regAbs) {
          this.reloadRegistry(project);
        } else if (resolved === baseAbs) {
          this.reloadBaseline(project);
        }
      }
    }
  }

  private restartWatchers(): void {
    this.disposeWatchers();
    this.startWatchers();
  }

  private startWatchers(): void {
    const watchedDirs = new Map<
      string,
      { project: ProjectState; targets: Map<string, "config" | "registry" | "baseline"> }[]
    >();

    const register = (project: ProjectState, fileAbs: string, kind: "config" | "registry" | "baseline") => {
      const dir = dirname(fileAbs);
      const base = relative(dir, fileAbs);
      if (!existsSync(dir)) return;
      let entries = watchedDirs.get(dir);
      if (!entries) {
        entries = [];
        watchedDirs.set(dir, entries);
      }
      let entry = entries.find((e) => e.project === project);
      if (!entry) {
        entry = { project, targets: new Map() };
        entries.push(entry);
      }
      entry.targets.set(base, kind);
    };

    for (const project of this.projects) {
      try {
        register(project, resolve(project.loaded.root, CONFIG_FILE), "config");
        register(project, resolve(registryPath(project.loaded.root, project.loaded.config.registry)), "registry");
        register(project, resolve(baselinePath(project.loaded)), "baseline");
      } catch {
        // Ignore invalid paths during watcher setup.
      }
    }

    for (const [dir, entries] of watchedDirs) {
      try {
        const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
          const name = typeof filename === "string" ? filename : null;
          for (const entry of entries) {
            const kinds: ("config" | "registry" | "baseline")[] = [];
            if (name) {
              const k = entry.targets.get(name);
              if (k) kinds.push(k);
            } else {
              kinds.push(...entry.targets.values());
            }
            for (const kind of kinds) {
              const key = `${entry.project.loaded.root}:${kind}`;
              const prev = this.watchTimers.get(key);
              if (prev) clearTimeout(prev);
              this.watchTimers.set(
                key,
                setTimeout(() => {
                  this.watchTimers.delete(key);
                  if (kind === "config") void this.reloadConfig(entry.project);
                  else if (kind === "registry") this.reloadRegistry(entry.project);
                  else this.reloadBaseline(entry.project);
                }, 60),
              );
            }
          }
        });
        watcher.on("error", () => {
          // Ignore transient watcher errors (e.g. directory removed).
        });
        this.watchers.push(watcher);
      } catch {
        // Platform or permission error setting up fs.watch; client didChangeWatchedFiles still works.
      }
    }
  }

  private disposeWatchers(): void {
    for (const timer of this.watchTimers.values()) clearTimeout(timer);
    this.watchTimers.clear();
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.watchers = [];
  }

  dispose(): void {
    this.disposeWatchers();
  }
}
