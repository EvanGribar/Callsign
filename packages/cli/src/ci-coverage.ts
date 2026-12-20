import { statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { toPosix } from "./util.js";
import { findWorkspace, listProjects } from "./workspaces.js";

/**
 * Whether a CI file runs `callsign check` for one particular project.
 *
 * In a monorepo a workflow that runs `callsign check --cwd packages/a` (or with
 * `working-directory: packages/a`, or `pnpm --filter a ...`) checks only that
 * package; a plain `callsign check` at a workspace root checks every Callsign
 * project in it. A project is covered when a command's directory is the project
 * itself, or a workspace root that lists it. This is a text heuristic over the
 * workflow, not a YAML or shell parser: a command it cannot place (a directory
 * that is a `${{ ... }}` expression) is given the benefit of the doubt.
 */

export const CHECK_COMMAND = /\bcallsign(?:\.js)?\s+(?:--cwd[=\s]+\S+\s+)?check\b/;
/** The first-party GitHub Action (`uses: EvanGribar/Callsign@v0.3.1`), which runs `callsign check`. */
export const CHECK_ACTION = /\buses:\s*["']?[\w.-]+\/callsign@/i;

export interface CiScriptSource {
  /** Absolute directory of the package.json that defines the scripts. */
  base: string;
  scripts: Record<string, string>;
}

export interface CiProject {
  /** Absolute project root. */
  root: string;
  /** `name` from its package.json, if any. */
  name: string | null;
  /** The project's own scripts, defined in its package.json. */
  own: CiScriptSource | null;
  /** The workspace root's scripts, when the project is a workspace package below it. */
  workspaceRoot: CiScriptSource | null;
}

/** Text of a regular file (following symlinks), or null for a directory, a dangling link or anything unreadable. */
export function readTextFile(path: string, read: (p: string) => string): string | null {
  try {
    if (!statSync(path).isFile()) return null;
    return read(path);
  } catch {
    return null;
  }
}

/** True for a directory (following symlinks); false for a file, a dangling link or a missing path. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- command lines

const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, "$2");
const hasExpression = (s: string) => /\$\{\{|\$\(|\$\{?\w/.test(s);

/** Commands of a script or a `run:` block, one per entry (`&&`, `||`, `;`, `|` and new lines separate them). */
function segments(text: string): string[] {
  return text
    .split(/\r?\n|&&|\|\||;|\|/)
    .map((s) => s.trim())
    .filter(Boolean);
}

interface Invocation {
  /** Directories named by `--cwd`, `--dir`, `--prefix` or `-C`, in order. */
  dirs: string[];
  /** Package selectors from `--filter` / `-F` / `--workspace`. */
  filters: string[];
  recursive: boolean;
}

function parseInvocation(tokens: string[]): Invocation {
  const out: Invocation = { dirs: [], filters: [], recursive: false };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const eq = /^(--[\w-]+)=(.*)$/.exec(t);
    const flag = eq ? eq[1]! : t;
    const value = () => (eq ? unquote(eq[2]!) : unquote(tokens[++i] ?? ""));
    if (flag === "--cwd" || flag === "--dir" || flag === "--prefix" || flag === "-C") out.dirs.push(value());
    else if (flag === "--filter" || flag === "-F" || flag === "--workspace") out.filters.push(value());
    else if (flag === "-r" || flag === "--recursive" || flag === "--workspaces") out.recursive = true;
  }
  return out;
}

// ---------------------------------------------------------------- workflow steps

interface Step {
  text: string;
  /** `working-directory:` of the step, if any. */
  workingDirectory: string | null;
}

/**
 * The steps of a GitHub Actions workflow (blocks that start with `- key:`), and a
 * workflow-wide default `working-directory` (from `defaults.run`). Files that are
 * not in that shape (GitLab, Jenkins, ...) come back as one step with all the text.
 */
function stepsOf(text: string): { steps: Step[]; defaultDirectory: string | null } {
  const lines = text.split(/\r?\n/);
  const blocks: string[][] = [];
  const outside: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const m =
      /^(\s*)-\s+(?:name|uses|run|id|if|with|env|shell|working-directory|continue-on-error|timeout-minutes)\s*:/.exec(
        lines[i]!,
      );
    if (!m) {
      outside.push(lines[i]!);
      i++;
      continue;
    }
    const indent = m[1]!.length;
    const block = [lines[i]!];
    i++;
    while (i < lines.length && (lines[i]!.trim() === "" || /^\s*/.exec(lines[i]!)![0].length > indent))
      block.push(lines[i++]!);
    blocks.push(block);
  }
  const wd = (s: string): string | null => {
    const m = /^\s*(?:-\s+)?working-directory:\s*(?:"((?:\\.|[^"\\\r\n])*)"|'((?:''|[^'\r\n])*)'|([^\s"'#]+))/m.exec(s);
    if (!m) return null;
    if (m[1] !== undefined) {
      try {
        return JSON.parse(`"${m[1]}"`) as string;
      } catch {
        return m[1];
      }
    }
    if (m[2] !== undefined) return m[2].replace(/''/g, "'");
    return m[3] ?? null;
  };
  if (blocks.length === 0) return { steps: [{ text, workingDirectory: null }], defaultDirectory: null };
  return {
    steps: blocks.map((b) => ({ text: b.join("\n"), workingDirectory: wd(b.join("\n")) })),
    defaultDirectory: wd(outside.join("\n")),
  };
}

// ---------------------------------------------------------------- matching a project

function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*?/g, ".*")}$`);
}

export class CiCoverage {
  private readonly names: string[];

  constructor(
    /** The directory the CI file belongs to (the repository root, or a parent of the project). */
    private readonly repoDir: string,
    private readonly project: CiProject,
  ) {
    const ws = findWorkspace(project.root);
    this.names = [
      ...(project.name ? [project.name] : []),
      toPosix(relative(repoDir, project.root)) || ".",
      ...(ws ? [toPosix(relative(ws.root, project.root)) || "."] : []),
    ];
  }

  /** Whether running `callsign check` in `dir` (absolute, or null when it cannot be told) checks this project. */
  private covers(dir: string | null): boolean {
    if (dir === null) return true;
    const abs = resolve(dir);
    if (abs === resolve(this.project.root)) return true;
    return listProjects(abs)?.some((p) => resolve(p.root) === resolve(this.project.root)) ?? false;
  }

  private selects(filter: string): boolean {
    let v = filter
      .trim()
      .replace(/^\.\.\./, "")
      .replace(/\.\.\.$/, "")
      .replace(/^\{(.*)\}$/, "$1")
      .replace(/^\.\//, "");
    if (v.startsWith("!")) return false;
    v = v.replace(/\/$/, "");
    const re = globToRegExp(v);
    return this.names.some((n) => re.test(n));
  }

  /** `base` joined with the directories of an invocation; null when one of them cannot be told. */
  private place(base: string | null, dirs: string[]): string | null {
    let at = base;
    for (const d of dirs) {
      if (at === null || hasExpression(d)) return null;
      at = resolve(at, d);
    }
    return at;
  }

  /** Does this command (a segment with `callsign check` in it) check the project, run from `base`? */
  private checkCovers(segment: string, base: string | null): boolean {
    const inv = parseInvocation(segment.split(/\s+/));
    if (inv.filters.length > 0) return inv.filters.some((f) => this.selects(f));
    return this.covers(this.place(base, inv.dirs));
  }

  /** Does a script body run `callsign check` for the project, with the script defined in `source`? */
  private bodyCovers(body: string, source: CiScriptSource): boolean {
    return segments(body).some((seg) => CHECK_COMMAND.test(seg) && this.checkCovers(seg, source.base));
  }

  /** Does this command run one of the package scripts that checks the project? */
  private scriptCovers(segment: string, stepDir: string | null): boolean {
    const tokens = segment.split(/\s+/);
    const m = tokens.findIndex((t) => /^(?:npm|pnpm|yarn|bun)$/.test(t));
    if (m < 0) return false;
    const { own, workspaceRoot } = this.project;
    for (const [source, isRoot] of [
      [own, false],
      [workspaceRoot, true],
    ] as const) {
      if (!source) continue;
      for (const [name, body] of Object.entries(source.scripts)) {
        const at = tokens.indexOf(name, m + 1);
        if (at < 0 || !CHECK_COMMAND.test(body) || !this.bodyCovers(body, source)) continue;
        const inv = parseInvocation(tokens.slice(m + 1, at));
        const runDir = this.place(stepDir, inv.dirs);
        if (isRoot) {
          // A root script runs where the package manager runs: no package selected, at the workspace root.
          if (
            inv.filters.length === 0 &&
            !inv.recursive &&
            (runDir === null || resolve(runDir) === resolve(source.base))
          )
            return true;
        } else if (inv.filters.length > 0) {
          if (inv.filters.some((f) => this.selects(f))) return true;
        } else if (
          this.covers(runDir) &&
          (inv.recursive || runDir === null || resolve(runDir) === resolve(this.project.root))
        )
          return true;
      }
    }
    return false;
  }

  /** Whether the CI file `text` runs `callsign check` for the project. */
  runsCheck(text: string): boolean {
    const { steps, defaultDirectory } = stepsOf(text);
    for (const step of steps) {
      const wd = step.workingDirectory ?? defaultDirectory;
      const stepDir = wd === null ? this.repoDir : hasExpression(wd) ? null : resolve(this.repoDir, wd);
      if (CHECK_ACTION.test(step.text)) {
        // The action takes the folder as an input (default "."), relative to the repository root.
        const input = step.workingDirectory;
        if (this.covers(input === null ? this.repoDir : hasExpression(input) ? null : resolve(this.repoDir, input)))
          return true;
      }
      for (const seg of segments(step.text)) {
        if (CHECK_COMMAND.test(seg) && this.checkCovers(seg, stepDir)) return true;
        if (this.scriptCovers(seg, stepDir)) return true;
      }
    }
    return false;
  }
}
