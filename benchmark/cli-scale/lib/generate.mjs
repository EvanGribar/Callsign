// Deterministic synthetic projects for the CLI scale benchmark.
//
// A project is `files` source files of about `sitesPerFile` error locations each, in directories of
// 20 files. Every directory has an errors.ts with a shared class that other files import, so
// cross-file resolution is exercised. The mix of locations is fixed (no randomness):
//   70% throw new Error / TypeError / RangeError      (plain, proven)
//   10% throw new <local class>                       (class declared in the same file)
//   10% throw new <imported class>                    (class from the directory's errors.ts)
//   5%  Promise.reject(new Error(...))
//   5%  throw <lookup>[key]                           (cannot be proven: ambiguous, not counted)
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const FILES_PER_DIR = 20;

/** Source text of file `f` in a project with `sitesPerFile` locations; also how many are provable. */
export function sourceFile(f, sitesPerFile) {
  const dir = Math.floor(f / FILES_PER_DIR);
  const lines = [`import { SharedError${dir} } from "./errors";`, `class LocalError${f} extends Error {}`, ""];
  let provable = 0;
  for (let i = 0; i < sitesPerFile; i++) {
    const m = (f * 7 + i) % 20; // spreads the mix evenly, deterministically
    const sig = `export function fn${f}_${i}(input: string, n: number)`;
    let body;
    if (m < 14) {
      body = `throw new ${["Error", "TypeError", "RangeError"][m % 3]}(\`bad input in ${f}.${i}: \${input}\`);`;
      provable++;
    } else if (m < 16) {
      body = `throw new LocalError${f}("local failure ${i}");`;
      provable++;
    } else if (m < 18) {
      body = `throw new SharedError${dir}("shared failure ${i}");`;
      provable++;
    } else if (m < 19) {
      body = `return Promise.reject(new Error("async failure ${i}"));`;
      provable++;
    } else {
      body = `throw ({ a: new Error("x") } as Record<string, Error>)[input];`;
    }
    lines.push(`${sig} {`, `  if (n < ${i}) {`, `    ${body}`, `  }`, `  return n + ${i};`, `}`, "");
  }
  return { text: lines.join("\n"), provable };
}

export function errorsFile(dir) {
  return `export class SharedError${dir} extends Error {}\n`;
}

/**
 * Write one project into `root` and return what was written.
 * `sites` is the target number of error locations (rounded up to whole files).
 */
export function writeProject(root, { sites, sitesPerFile = 10, prefix = "src", namespace = "APP" }) {
  const files = Math.max(1, Math.ceil(sites / sitesPerFile));
  let provable = 0;
  const write = (rel, text) => {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  };
  write("callsign.config.json", JSON.stringify({ namespace, include: [`${prefix}/**/*.ts`] }));
  write("package.json", JSON.stringify({ name: `bench-${namespace.toLowerCase()}`, private: true }));
  for (let f = 0; f < files; f++) {
    const dir = Math.floor(f / FILES_PER_DIR);
    if (f % FILES_PER_DIR === 0) write(`${prefix}/d${dir}/errors.ts`, errorsFile(dir));
    const s = sourceFile(f, sitesPerFile);
    provable += s.provable;
    write(`${prefix}/d${dir}/f${f}.ts`, s.text);
  }
  return { files, provable, total: files * sitesPerFile };
}

/** A package's namespace: `P000`, `P001`, ... `P999`, `P1000` (never truncated, so no two packages collide). */
export function packageNamespace(index) {
  return `P${String(index).padStart(3, "0")}`;
}

/** A monorepo: `packages` workspace packages, each its own namespace, sharing `sites` between them. */
export function writeMonorepo(root, { sites, packages, sitesPerFile = 10 }) {
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "bench-monorepo", private: true }));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
  let provable = 0;
  let files = 0;
  const each = Math.ceil(sites / packages);
  for (let p = 0; p < packages; p++) {
    const pkgRoot = join(root, "packages", `p${p}`);
    mkdirSync(pkgRoot, { recursive: true });
    const ns = packageNamespace(p);
    const r = writeProject(pkgRoot, { sites: each, sitesPerFile, namespace: ns });
    provable += r.provable;
    files += r.files;
  }
  return { files, provable, packages };
}

/** Edit ~`fraction` of the files the way real work does: a line added at the top (shifts every line), a new throw appended. */
export function editProject(root, { files, fraction = 0.01, prefix = "src" }) {
  const n = Math.max(1, Math.round(files * fraction));
  const step = Math.max(1, Math.floor(files / n));
  const edited = [];
  return import("node:fs").then(({ readFileSync }) => {
    for (let f = 0, k = 0; f < files && k < n; f += step, k++) {
      const p = join(root, prefix, `d${Math.floor(f / FILES_PER_DIR)}`, `f${f}.ts`);
      const text = readFileSync(p, "utf8");
      writeFileSync(p, `// touched\n${text}\nexport function added${f}() {\n  throw new Error("added later");\n}\n`);
      edited.push(p);
    }
    return edited;
  });
}
