/**
 * Which languages a project is written in, so `init` can write a config that covers all of them.
 */
import { join, posix } from "node:path";
import { globSync } from "tinyglobby";
import { insideRootChecker } from "../boundary.js";
import { INSTALLER_NAME } from "../discover.js";
import { includeGlob, JS_EXTENSIONS, LANGUAGES, languageOf } from "./catalog.js";
import { toPosix } from "../util.js";

export interface LanguageUse {
  /** Catalog id, or `javascript` for JavaScript and TypeScript. */
  id: string;
  name: string;
  files: number;
  /**
   * `native`: Callsign finds errors, gives them codes and a runtime carries the codes.
   * `annotations`: Callsign registers `callsign:failure` marks written in comments.
   */
  support: "native" | "annotations";
  /** Whether a new config covers it (see `detectLanguages`). */
  included: boolean;
  /** Why it is or is not covered. */
  reason: string;
}

/**
 * The project files that show a language is part of the project and not a stray script. A native
 * language's errors get rewritten and need its runtime, so it is covered only with one of these.
 */
const MANIFESTS: Record<string, string[]> = {
  javascript: ["package.json", "deno.json", "deno.jsonc", "tsconfig.json", "jsconfig.json"],
  python: ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "requirements*.txt", "Pipfile", "uv.lock", "poetry.lock", "pdm.lock"],
  go: ["go.mod"],
  java: ["pom.xml", "build.gradle", "build.gradle.kts"],
  kotlin: ["build.gradle.kts", "build.gradle", "pom.xml"],
  csharp: ["*.csproj", "*.sln", "*.slnx"],
  php: ["composer.json"],
  ruby: ["Gemfile", "*.gemspec"],
  // Annotation-only languages: their manifest shows the language is part of the project.
  rust: ["Cargo.toml"],
  swift: ["Package.swift"],
  scala: ["build.sbt"],
  elixir: ["mix.exs"],
  dart: ["pubspec.yaml"],
};

/** Directories that hold dependencies, build output or tooling, never the project's own source. */
const NEVER = [
  "**/.git/**", "**/node_modules/**", "**/dist/**", "**/build/**", "**/out/**", "**/coverage/**", "**/.next/**", "**/.turbo/**",
  "**/vendor/**", "**/.venv/**", "**/venv/**", "**/site-packages/**", "**/__pycache__/**", "**/target/**",
  "**/bin/**", "**/obj/**", "**/.gradle/**", "**/Pods/**", "**/.bundle/**", "**/_build/**", "**/deps/**", "**/.dart_tool/**",
];

/** Test and dependency paths a new config leaves out, per language. */
const EXCLUDES: Record<string, string[]> = {
  javascript: ["**/*.test.*", "**/*.spec.*"],
  python: ["**/test_*.py", "**/*_test.py", "**/tests/**", "**/.venv/**", "**/venv/**", "**/site-packages/**"],
  go: ["**/*_test.go", "**/vendor/**", "**/testdata/**"],
  java: ["**/src/test/**", "**/target/**"],
  kotlin: ["**/src/test/**", "**/target/**", "**/.gradle/**"],
  csharp: ["**/bin/**", "**/obj/**", "**/*.Tests/**", "**/*Tests/**"],
  php: ["**/vendor/**", "**/tests/**"],
  ruby: ["**/spec/**", "**/test/**", "**/vendor/**"],
  rust: ["**/target/**", "**/tests/**"],
  swift: ["**/Tests/**", "**/.build/**"],
  scala: ["**/src/test/**", "**/target/**"],
  elixir: ["**/test/**", "**/_build/**", "**/deps/**"],
  dart: ["**/test/**", "**/.dart_tool/**"],
};

const JS_EXT_SET = new Set(JS_EXTENSIONS);
const ALL_SOURCE_EXTS = [...new Set([...JS_EXTENSIONS, ...LANGUAGES.flatMap((l) => l.extensions)].map((e) => e.slice(1)))];
const ALL_MANIFEST_PATTERNS = [...new Set(Object.values(MANIFESTS).flat())].map((m) => `**/${m}`);
const DETECT_PATTERNS = [`**/*.{${ALL_SOURCE_EXTS.join(",")}}`, ...ALL_MANIFEST_PATTERNS];

interface ManifestMatcher {
  id: string;
  exact: Set<string>;
  patterns: RegExp[];
}

const MANIFEST_MATCHERS: ManifestMatcher[] = Object.entries(MANIFESTS).map(([id, names]) => {
  const exact = new Set<string>();
  const patterns: RegExp[] = [];
  for (const name of names) {
    if (name.includes("*")) {
      patterns.push(new RegExp(`^${name.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`));
    } else {
      exact.add(name);
    }
  }
  return { id, exact, patterns };
});

function extensionOf(file: string): string {
  const base = posix.basename(file);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot);
}

export function detectLanguages(root: string): LanguageUse[] {
  const insideRoot = insideRootChecker(root, { rejectSymlinks: true });
  const matched = globSync(DETECT_PATTERNS, {
    cwd: root,
    ignore: [...NEVER, "**/*.d.ts", "**/*.d.mts", "**/*.d.cts", "**/*.min.js", `**/${INSTALLER_NAME}`],
    onlyFiles: true,
    dot: false,
    expandDirectories: false,
    followSymbolicLinks: false,
  });

  const counts = new Map<string, number>();
  const manifestsFound = new Set<string>();
  for (const entry of matched) {
    const f = toPosix(entry);
    if (!insideRoot(join(root, f))) continue;

    const lang = languageOf(f);
    if (lang) {
      counts.set(lang.id, (counts.get(lang.id) ?? 0) + 1);
    } else {
      const ext = extensionOf(f);
      if (ext && (JS_EXT_SET.has(ext) || JS_EXT_SET.has(ext.toLowerCase()))) {
        counts.set("javascript", (counts.get("javascript") ?? 0) + 1);
      }
    }

    const base = posix.basename(f);
    for (const matcher of MANIFEST_MATCHERS) {
      if (manifestsFound.has(matcher.id)) continue;
      if (matcher.exact.has(base) || matcher.patterns.some((re) => re.test(base))) {
        manifestsFound.add(matcher.id);
      }
    }
  }

  // Source files decide native languages. Annotation-only languages can also be found by their
  // manifest alone; native languages still need source files, because Callsign only wraps errors in
  // a language whose runtime is set up.
  const annotationManifestIds = Object.keys(MANIFESTS).filter((id) => {
    const lang = LANGUAGES.find((l) => l.id === id);
    return lang !== undefined && !lang.native && manifestsFound.has(id) && !counts.has(id);
  });
  const sourceFound = [...counts.entries()].map(([id, n]) => {
    const lang = LANGUAGES.find((l) => l.id === id);
    const support: LanguageUse["support"] = lang && !lang.native ? "annotations" : "native";
    return { id, name: lang?.name ?? "JavaScript / TypeScript", files: n, support, manifest: manifestsFound.has(id) };
  });
  const manifestFound = annotationManifestIds.map((id) => {
    const lang = LANGUAGES.find((l) => l.id === id);
    return { id, name: lang?.name ?? "JavaScript / TypeScript", files: 0, support: "annotations" as const, manifest: true };
  });
  const found = [...sourceFound, ...manifestFound];
  // A JavaScript manifest with no source files yet keeps the default JS config instead of letting a
  // zero-file annotation manifest take over.
  if (counts.size === 0 && manifestsFound.has("javascript") && manifestFound.length > 0) {
    found.push({ id: "javascript", name: "JavaScript / TypeScript", files: 0, support: "native", manifest: true });
  }
  // The language with the most files is the project's own, manifest or not.
  const dominant = [...found].sort((x, y) => y.files - x.files || x.id.localeCompare(y.id))[0]?.id;
  const nativeCovered = found.some((l) => l.support === "native" && (l.manifest || l.id === dominant));
  const uses: LanguageUse[] = found.map(({ manifest, ...l }) => {
    if (l.support === "native") {
      if (manifest) return { ...l, included: true, reason: "a project language (it has a manifest)" };
      if (l.id === dominant) return { ...l, included: true, reason: "the project's main language" };
      const files = (MANIFESTS[l.id] ?? []).join(", ");
      return { ...l, included: false, reason: `no ${files} found, so these may be stray scripts; add its glob to "include" to cover them (generate then needs the ${l.name} runtime)` };
    }
    if (manifest || l.id === dominant || !nativeCovered) return { ...l, included: true, reason: "annotations only: callsign:failure marks are registered" };
    return { ...l, included: false, reason: `annotations only; add its glob to "include" to register callsign:failure marks in ${l.name}` };
  });
  return uses.sort((a, b) => Number(b.included) - Number(a.included) || b.files - a.files || a.id.localeCompare(b.id));
}

/** The include and exclude globs of a new config for these languages (JavaScript when there are none). */
export function configFor(langs: LanguageUse[]): { include: string[]; exclude: string[] } {
  const covered = langs.filter((l) => l.included).map((l) => l.id);
  const ids = covered.length ? covered : ["javascript"];
  const include = ids.map((id) => (id === "javascript" ? includeGlob(JS_EXTENSIONS) : includeGlob(LANGUAGES.find((l) => l.id === id)!.extensions)));
  const exclude = [...new Set(ids.flatMap((id) => EXCLUDES[id] ?? []))];
  return { include, exclude };
}
