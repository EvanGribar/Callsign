#!/usr/bin/env node
/**
 * End to end, for every language with a native runtime: copy the example project in
 * runtimes/examples/<language>, let the CLI give its errors codes, then build and run the
 * rewritten program with that language's runtime and check that every error it raises carries
 * exactly the code `generate` wrote for it.
 *
 * This proves what unit tests cannot: that the rewritten source still compiles, that the import
 * Callsign added resolves, and that the code reaches the error at run time.
 *
 *   node scripts/languages-e2e.mjs                 # every language whose toolchain is installed
 *   node scripts/languages-e2e.mjs python go       # only these
 *   node scripts/languages-e2e.mjs --require-all   # fail instead of skipping a missing toolchain (CI)
 *
 * Toolchains are found on PATH, or set with CALLSIGN_PYTHON, CALLSIGN_GO, JAVA_HOME,
 * CALLSIGN_KOTLINC, CALLSIGN_DOTNET, CALLSIGN_PHP and CALLSIGN_RUBY. Needs `pnpm build` first.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { buildPythonWheel, wheelFilename } from "./python-wheel.mjs";

const repo = resolve(import.meta.dirname, "..");
const cli = join(repo, "packages/cli/dist/bin.js");
const runtimes = join(repo, "runtimes");
const exe = process.platform === "win32" ? ".exe" : "";

const args = process.argv.slice(2);
const requireAll = args.includes("--require-all");
const only = args.filter((a) => !a.startsWith("--"));

function which(name, envVar) {
  if (envVar && process.env[envVar]) return process.env[envVar];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    for (const ext of process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]) {
      const p = join(dir, name + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

function javaTool(name) {
  if (process.env.JAVA_HOME) {
    const p = join(process.env.JAVA_HOME, "bin", name + exe);
    if (existsSync(p)) return p;
  }
  return which(name);
}

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, {
    encoding: "utf8",
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd),
    ...opts,
  });
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(" ")} failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

const callsign = (dir, ...argv) => {
  const r = spawnSync(process.execPath, [cli, "--cwd", dir, ...argv], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr, json: argv.includes("--json") ? JSON.parse(r.stdout) : null };
};

function javaSources(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile() && e.name.endsWith(".java")) out.push(join(e.parentPath ?? e.path, e.name));
  }
  return out;
}

/** How to build and run each example, given the toolchain. Each prints one `CODE <code>` line per error. */
const LANGUAGES = {
  python: {
    codes: 3,
    tool: () => which("python3", "CALLSIGN_PYTHON") ?? which("python"),
    run: (dir, py) => {
      const version = JSON.parse(readFileSync(join(repo, "packages/cli/package.json"), "utf8")).version;
      const wheel = join(dir, wheelFilename(version));
      writeFileSync(wheel, buildPythonWheel(repo, version));
      const fromWheel = run(py, ["main.py"], {
        cwd: dir,
        env: { ...process.env, PYTHONPATH: [wheel, dir].join(delimiter) },
      });
      rmSync(wheel, { force: true });
      const fromSrc = run(py, ["main.py"], {
        cwd: dir,
        env: { ...process.env, PYTHONPATH: [join(runtimes, "python/src"), dir].join(delimiter) },
      });
      if (fromWheel !== fromSrc) throw new Error("python wheel output differed from source package");
      return fromWheel;
    },
  },
  go: {
    codes: 3,
    tool: () => which("go", "CALLSIGN_GO"),
    prepare: (dir) => {
      const mod = join(dir, "go.mod");
      writeFileSync(
        mod,
        readFileSync(mod, "utf8").replace(
          "=> ../../go/callsign",
          `=> ${join(runtimes, "go/callsign").replaceAll("\\", "/")}`,
        ),
      );
    },
    run: (dir, go) => {
      run(go, ["vet", "./..."], { cwd: dir });
      return run(go, ["run", "."], { cwd: dir });
    },
  },
  java: {
    codes: 2,
    tool: () => (javaTool("javac") && javaTool("java") ? javaTool("javac") : null),
    run: (dir, javac) => {
      const out = join(dir, "out");
      run(javac, [
        "-d",
        out,
        ...javaSources(join(runtimes, "jvm/src/main/java")),
        ...javaSources(join(dir, "src")),
        join(dir, "Main.java"),
      ]);
      return run(javaTool("java"), ["-cp", out, "Main"]);
    },
  },
  kotlin: {
    codes: 2,
    tool: () => (javaTool("javac") ? which("kotlinc", "CALLSIGN_KOTLINC") : null),
    run: (dir, kotlinc) => {
      const out = join(dir, "out");
      run(javaTool("javac"), ["-d", out, ...javaSources(join(runtimes, "jvm/src/main/java"))]);
      run(kotlinc, ["-cp", out, "-d", out, join(dir, "src/Orders.kt"), join(dir, "Main.kt")]);
      const kotlinHome = dirname(dirname(realpathSync(kotlinc)));
      const stdlib = readdirSync(join(kotlinHome, "lib")).find((f) => f === "kotlin-stdlib.jar");
      if (!stdlib) throw new Error(`kotlin-stdlib.jar not found under ${join(kotlinHome, "lib")}`);
      return run(javaTool("java"), ["-cp", [out, join(kotlinHome, "lib", stdlib)].join(delimiter), "MainKt"]);
    },
  },
  csharp: {
    codes: 3,
    tool: () => which("dotnet", "CALLSIGN_DOTNET"),
    prepare: (dir) => {
      writeFileSync(
        join(dir, "Example.csproj"),
        `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net8.0</TargetFramework><ImplicitUsings>disable</ImplicitUsings><TreatWarningsAsErrors>true</TreatWarningsAsErrors></PropertyGroup>
  <ItemGroup><ProjectReference Include="${join(runtimes, "dotnet/src/Callsign.Runtime/Callsign.Runtime.csproj")}" /></ItemGroup>
</Project>
`,
      );
    },
    run: (dir, dotnet) =>
      run(dotnet, ["run", "--project", join(dir, "Example.csproj")], {
        cwd: dir,
        env: { ...process.env, DOTNET_NOLOGO: "1", DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
      }),
  },
  php: {
    codes: 2,
    tool: () => which("php", "CALLSIGN_PHP"),
    run: (dir, php) => {
      run(php, ["-l", join(dir, "src/Orders.php")]);
      return run(php, ["main.php"], {
        cwd: dir,
        env: { ...process.env, CALLSIGN_PHP_RUNTIME: join(runtimes, "php/src/callsign.php") },
      });
    },
  },
  ruby: {
    codes: 4,
    tool: () => which("ruby", "CALLSIGN_RUBY"),
    run: (dir, ruby) => run(ruby, ["-I", join(runtimes, "ruby/lib"), "main.rb"], { cwd: dir }),
  },
};

let failed = 0;
let skipped = 0;
for (const [name, lang] of Object.entries(LANGUAGES)) {
  if (only.length && !only.includes(name)) continue;
  const dir = mkdtempSync(join(tmpdir(), `callsign-${name}-`));
  try {
    cpSync(join(runtimes, "examples", name), dir, { recursive: true });
    lang.prepare?.(dir);

    // 1. Callsign gives every error a code, and the result is stable.
    const before = callsign(dir, "check", "--json");
    if (before.code !== 1) throw new Error(`check before generate should fail, got ${before.code}`);
    const gen = callsign(dir, "generate", "--json");
    if (gen.code !== 0) throw new Error(`generate failed: ${gen.out}${gen.err}`);
    const assigned = gen.json.assigned.filter((s) => s.type !== "failure-site").map((s) => s.code);
    if (assigned.length !== lang.codes)
      throw new Error(
        `expected ${lang.codes} codes, generate assigned ${assigned.length}: ${JSON.stringify(gen.json.assigned, null, 2)}\nambiguous: ${JSON.stringify(gen.json.ambiguous)}`,
      );
    const check = callsign(dir, "check", "--json");
    if (check.code !== 0) throw new Error(`check after generate failed: ${JSON.stringify(check.json.issues, null, 2)}`);
    const again = callsign(dir, "generate", "--json");
    if (again.json.assigned.length !== 0 || again.json.registry.changed)
      throw new Error("a second generate changed something");

    // 2. The rewritten program builds, runs, and every error carries its code.
    const tool = lang.tool();
    if (!tool) {
      if (requireAll) throw new Error(`no ${name} toolchain found`);
      console.log(`- ${name}: codes generated and checked; build skipped (no toolchain found)`);
      skipped++;
      continue;
    }
    const printed = [...lang.run(dir, tool).matchAll(/^CODE (\S*)\s*$/gm)].map((m) => m[1]);
    const missing = assigned.filter((c) => !printed.includes(c));
    if (printed.length !== lang.codes || missing.length) {
      throw new Error(
        `the program reported codes ${JSON.stringify(printed)}, generate assigned ${JSON.stringify(assigned)}`,
      );
    }
    console.log(`✓ ${name}: ${assigned.length} codes generated, checked, compiled and carried at run time`);
  } catch (err) {
    failed++;
    console.error(`✗ ${name}: ${err.message}`);
    try {
      console.error(
        execFileSync("git", ["diff", "--no-index", "--stat", join(runtimes, "examples", name), dir], {
          encoding: "utf8",
        }),
      );
    } catch (e) {
      console.error(String(e.stdout ?? ""));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(
  failed
    ? `${failed} language(s) failed`
    : `All languages passed${skipped ? ` (${skipped} skipped for lack of a toolchain)` : ""}`,
);
process.exit(failed ? 1 : 0);
