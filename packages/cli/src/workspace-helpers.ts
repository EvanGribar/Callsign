import { join } from "node:path";
import { CONFIG_FILE, ConfigError, loadConfig, type LoadedConfig } from "./config.js";
import type { WorkspaceProject } from "./workspaces.js";

export interface LoadedProject extends WorkspaceProject {
  loaded: LoadedConfig;
}

/**
 * Attribute a thrown error to the workspace project that failed, prefixing its message with the
 * package directory and recording `workspace` for `--json` output while preserving the error class.
 */
export function attributeWorkspaceError(dir: string, err: unknown): unknown {
  const label = dir === "." ? "workspace root" : dir;
  if (err instanceof Error) {
    if ((err as { workspace?: string }).workspace === undefined) {
      err.message = `${label}: ${err.message}`;
      (err as { workspace?: string }).workspace = dir;
    }
    return err;
  }
  const wrapped = new Error(`${label}: ${String(err)}`);
  (wrapped as { workspace?: string }).workspace = dir;
  return wrapped;
}

/**
 * Run `fn` on each workspace project sequentially (projects can share files, so never in parallel),
 * attributing any thrown error to the failing project directory.
 */
export async function runInWorkspace<T extends { dir: string }, R>(
  projects: T[],
  fn: (project: T) => Promise<R> | R,
): Promise<R[]> {
  const out: R[] = [];
  for (const project of projects) {
    try {
      out.push(await fn(project));
    } catch (err) {
      throw attributeWorkspaceError(project.dir, err);
    }
  }
  return out;
}

/** Load each project's config; an invalid one stops the command, naming the project. */
export function loadProjects(projects: WorkspaceProject[]): LoadedProject[] {
  return projects.map((p) => {
    try {
      return { ...p, loaded: loadConfig(p.root) };
    } catch (err) {
      if (err instanceof ConfigError) {
        const wrapped = new ConfigError(`${join(p.dir, CONFIG_FILE).replace(/\\/g, "/")}: ${err.message}`, err.details);
        (wrapped as { workspace?: string }).workspace = p.dir;
        throw wrapped;
      }
      throw attributeWorkspaceError(p.dir, err);
    }
  });
}

/** `{ dir, name, namespace }`: how a project is shown in results. */
export function describeProject(p: LoadedProject): { dir: string; name: string | null; namespace: string } {
  return { dir: p.dir, name: p.name, namespace: p.loaded.config.namespace };
}

/** A path from the workspace root. */
export function fromRoot(dir: string, file: string): string {
  return dir === "." ? file : `${dir}/${file}`;
}

/** A command that needs one project was run at a workspace root with several. */
export class WorkspaceRootError extends Error {
  constructor(
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "WorkspaceRootError";
  }
}
