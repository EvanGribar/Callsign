#!/usr/bin/env node
// Installs each native runtime package from a release folder with its real package manager and
// proves it works: a program that identifies an exception and reads the code back.
//   node scripts/verify-native-packages.mjs <release-dir> [--require-all]
// Packages whose toolchain is missing are skipped unless --require-all is given (CI release job).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const requireAll = args.includes("--require-all");
const dir = resolve(args.find((a) => !a.startsWith("--")) ?? "release");
const find = (re) => readdirSync(dir).find((f) => re.test(f));
const run = (cmd, argv, opts = {}) => {
  const r = spawnSync(cmd, argv, { encoding: "utf8", shell: process.platform === "win32", ...opts });
  if (r.error || r.status !== 0) throw new Error(`${cmd} ${argv.join(" ")} failed:\n${r.error ?? ""}${r.stdout}${r.stderr}`);
  return r.stdout.trim();
};
const available = (cmd, a = ["--version"]) => spawnSync(cmd, a, { stdio: "ignore", shell: process.platform === "win32" }).status === 0;
const CODE = "APP-8F29C2A1";

const checks = {
  php(tmp) {
    const zip = find(/^callsign-runtime-php-.+\.zip$/);
    const version = /php-(.+)\.zip$/.exec(zip)[1];
    writeFileSync(
      join(tmp, "composer.json"),
      JSON.stringify({
        repositories: [
          { type: "package", package: { name: "callsign/runtime", version, dist: { url: join(dir, zip), type: "zip" }, autoload: { files: ["src/callsign.php"] } } },
          { packagist: false },
        ],
        require: { "callsign/runtime": version },
      }),
    );
    writeFileSync(join(tmp, "main.php"), `<?php require __DIR__ . '/vendor/autoload.php'; $e = \\Callsign\\identify(new RuntimeException('x'), '${CODE}'); echo \\Callsign\\get_error_code($e);`);
    run("composer", ["install", "--no-interaction", "--no-progress"], { cwd: tmp });
    return run("php", ["main.php"], { cwd: tmp });
  },
  ruby(tmp) {
    const gem = find(/^callsign-runtime-.+\.gem$/);
    run("gem", ["install", "--local", "--no-document", "--install-dir", join(tmp, "gems"), join(dir, gem)]);
    const out = run("ruby", ["-e", `require "callsign"; e = Callsign.identify(RuntimeError.new("x"), "${CODE}"); puts Callsign.get_error_code(e)`], { env: { ...process.env, GEM_HOME: join(tmp, "gems"), GEM_PATH: join(tmp, "gems") } });
    return out;
  },
  jvm(tmp) {
    const jar = join(dir, find(/^callsign-runtime-jvm-.+\.jar$/));
    writeFileSync(join(tmp, "Main.java"), `import io.github.evangribar.callsign.Callsign; public class Main { public static void main(String[] a) { System.out.println(Callsign.getErrorCode(Callsign.identify(new RuntimeException("x"), "${CODE}"))); } }`);
    const sep = process.platform === "win32" ? ";" : ":";
    run("javac", ["--release", "8", "-cp", jar, "-d", tmp, join(tmp, "Main.java")]);
    const out = run("java", ["-cp", `${tmp}${sep}${jar}`, "Main"]);
    // The pom must be installable: Maven reads its coordinates when the jar goes into a local repository.
    if (available("mvn")) {
      const pom = join(dir, find(/^callsign-runtime-jvm-.+\.pom$/));
      run("mvn", ["-B", "-q", "install:install-file", `-Dfile=${jar}`, `-DpomFile=${pom}`, `-Dmaven.repo.local=${join(tmp, "m2")}`]);
    }
    return out;
  },
  dotnet(tmp) {
    const nupkg = find(/^Callsign\.Runtime\..+\.nupkg$/);
    const version = /Runtime\.(.+)\.nupkg$/.exec(nupkg)[1];
    const app = join(tmp, "app");
    mkdirSync(app);
    writeFileSync(join(app, "app.csproj"), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Callsign.Runtime" Version="${version}" /></ItemGroup></Project>`);
    writeFileSync(join(app, "Program.cs"), `using System; using CallsignRuntime; Console.WriteLine(Callsign.GetErrorCode(Callsign.Identify(new Exception("x"), "${CODE}")));`);
    writeFileSync(join(app, "nuget.config"), `<configuration><packageSources><clear /><add key="release" value="${dir}" /></packageSources></configuration>`);
    return run("dotnet", ["run", "--project", app, "--nologo", "-v", "q"], { env: { ...process.env, NUGET_PACKAGES: join(tmp, "nuget") } });
  },
};
const needs = { php: [/^callsign-runtime-php-/, "composer"], ruby: [/^callsign-runtime-.+\.gem$/, "gem"], jvm: [/^callsign-runtime-jvm-.+\.jar$/, "javac"], dotnet: [/^Callsign\.Runtime\..+\.nupkg$/, "dotnet"] };

let failed = false;
for (const [name, check] of Object.entries(checks)) {
  const [re, tool] = needs[name];
  if (!find(re)) {
    if (requireAll) { console.error(`✗ ${name}: no package in ${dir}`); failed = true; } else console.log(`- ${name}: no package in ${dir}, skipped`);
    continue;
  }
  if (!available(tool, tool === "javac" ? ["-version"] : ["--version"])) {
    if (requireAll) { console.error(`✗ ${name}: ${tool} not found`); failed = true; } else console.log(`- ${name}: ${tool} not found, skipped`);
    continue;
  }
  const tmp = mkdtempSync(join(tmpdir(), `callsign-native-${name}-`));
  try {
    const out = check(tmp);
    if (out.split(/\r?\n/).pop() !== CODE) throw new Error(`expected ${CODE}, got ${JSON.stringify(out)}`);
    console.log(`✓ ${name}: installed from the release package and carried ${CODE}`);
  } catch (e) {
    console.error(`✗ ${name}: ${e.message}`);
    failed = true;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
process.exit(failed ? 1 : 0);
