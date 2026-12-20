import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";

const repo = resolve(import.meta.dirname, "../..");
const version = JSON.parse(readFileSync(join(repo, "packages/cli/package.json"), "utf8")).version;
const dirs = [];
const counts = new Map();
let tamperAfterFirst = false;

function tempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const sha512 = (b) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
const sha1 = (b) => createHash("sha1").update(b).digest("hex");
const winShell = process.platform === "win32";

function run(cmd, argv, opts = {}) {
  return spawnSync(cmd, argv, { shell: winShell, encoding: "utf8", timeout: 180_000, ...opts });
}

describe("install-template pure helpers", () => {
  const text = readFileSync(join(repo, "scripts/install-template.mjs"), "utf8");
  const start = text.indexOf("// installer-pure-helpers:start");
  const end = text.indexOf("// installer-pure-helpers:end");
  assert.ok(start !== -1 && end > start, "pure helper markers present");
  const helpers = new Function(
    `${text.slice(start, end)}\nreturn { isSupportedNodeVersion, quoteWindowsShellArg, prepareSpawn, toPosix, localSpecForms, escapeJsonStringContent, yarnMajorFromVersion, isBerryYarnLockText, workspaceRootFlagFor, pnpmWorkspaceAddPlan, runnerForPackageManager, packageJsonSpec, npmLockSpecStrings, npmLockIntegrity, npmLockIntegrities, parsePnpmWorkspaceText, stripJsoncComments, matchWorkspaceDirs, findYarnBerryChecksum, rewriteTextLockfile, detectManualRuntimeIds, manualRuntimeGuidance };`,
  )();

  it("enforces Node.js ^22.18.0 || >=24.11.0", () => {
    assert.equal(helpers.isSupportedNodeVersion("21.7.3"), false);
    assert.equal(helpers.isSupportedNodeVersion("22.17.9"), false);
    assert.equal(helpers.isSupportedNodeVersion("23.0.0"), false);
    assert.equal(helpers.isSupportedNodeVersion("24.10.9"), false);
    assert.equal(helpers.isSupportedNodeVersion(""), false);
    assert.equal(helpers.isSupportedNodeVersion("not-a-version"), false);
    assert.equal(helpers.isSupportedNodeVersion("22.18.0"), true);
    assert.equal(helpers.isSupportedNodeVersion("24.11.0"), true);
    assert.equal(helpers.isSupportedNodeVersion("24.11.0-rc.1"), true);
    assert.equal(helpers.isSupportedNodeVersion("25.0.0"), true);

    const preload = "Object.defineProperty(process.versions, 'node', { value: '23.0.0' });";
    const r = spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, join(repo, "scripts/install-template.mjs"), "--help"],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Node\.js \^22\.18\.0 or >=24\.11\.0 is required \(this is 23\.0\.0\)\./);
  });

  it("quotes Windows shell arguments with spaces, quotes, trailing backslashes, and metacharacters", () => {
    assert.equal(helpers.quoteWindowsShellArg("install"), "install");
    assert.equal(helpers.quoteWindowsShellArg("--no-deps"), "--no-deps");
    assert.equal(helpers.quoteWindowsShellArg(""), '""');
    assert.equal(
      helpers.quoteWindowsShellArg("C:\\Users\\My User\\.venv\\Scripts\\python.exe"),
      '"C:\\Users\\My User\\.venv\\Scripts\\python.exe"',
    );
    assert.equal(helpers.quoteWindowsShellArg("C:\\My Dir\\"), '"C:\\My Dir\\\\"');
    assert.equal(helpers.quoteWindowsShellArg('a"b'), '"a\\"b"');
    assert.equal(helpers.quoteWindowsShellArg('a\\"b'), '"a\\\\\\"b"');
    assert.equal(helpers.quoteWindowsShellArg("C:\\tmp\\a&b\\pkg.whl"), '"C:\\tmp\\a&b\\pkg.whl"');
  });

  it("prepares Windows shell spawns with quoted commands/args and keeps non-shell/POSIX spawns unquoted", () => {
    const argv = ["pip", "install", "--no-deps", "--python", "C:\\My Project\\.venv\\Scripts\\python.exe", "C:\\My Tmp\\pkg.whl"];
    const winUv = helpers.prepareSpawn("uv", argv, { platform: "win32", windowsShell: true, cwd: "C:\\My Project" });
    assert.equal(winUv.cmd, "uv");
    assert.deepEqual(winUv.argv, [
      "pip",
      "install",
      "--no-deps",
      "--python",
      '"C:\\My Project\\.venv\\Scripts\\python.exe"',
      '"C:\\My Tmp\\pkg.whl"',
    ]);
    assert.deepEqual(winUv.options, { cwd: "C:\\My Project", shell: true });

    const posixUv = helpers.prepareSpawn("uv", argv, { platform: "linux", windowsShell: true, cwd: "/tmp/my project" });
    assert.equal(posixUv.cmd, "uv");
    assert.deepEqual(posixUv.argv, argv);
    assert.deepEqual(posixUv.options, { cwd: "/tmp/my project", shell: false });

    const directWin = helpers.prepareSpawn("C:\\My Project\\.venv\\Scripts\\python.exe", ["-m", "pip", "install", "C:\\My Tmp\\pkg.whl"], {
      platform: "win32",
      windowsShell: false,
    });
    assert.equal(directWin.cmd, "C:\\My Project\\.venv\\Scripts\\python.exe");
    assert.deepEqual(directWin.argv, ["-m", "pip", "install", "C:\\My Tmp\\pkg.whl"]);
    assert.deepEqual(directWin.options, { shell: false });
  });

  it("routes all spawnSync calls in install-template.mjs through the single unified helper", () => {
    const matches = text.match(/\bspawnSync\s*\(/g) ?? [];
    assert.equal(matches.length, 1, `expected exactly one spawnSync( call, found ${matches.length}`);
  });

  it("detects the Yarn major version", () => {
    assert.equal(helpers.yarnMajorFromVersion("1.22.22"), 1);
    assert.equal(helpers.yarnMajorFromVersion("4.5.0"), 4);
    assert.equal(helpers.yarnMajorFromVersion("2.4.3\n"), 2);
    assert.equal(helpers.yarnMajorFromVersion(""), null);
    assert.equal(helpers.yarnMajorFromVersion(undefined), null);
  });

  it("recognises a Berry lockfile", () => {
    assert.equal(helpers.isBerryYarnLockText("__metadata:\n  version: 8\n"), true);
    assert.equal(helpers.isBerryYarnLockText("# yarn lockfile v1\n"), false);
  });

  it("gives a workspace-root flag only where the manager supports it", () => {
    const base = { berry: false, hasPnpmWorkspace: true, pkgWorkspaces: true };
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "pnpm" }), ["-w"]);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "pnpm", hasPnpmWorkspace: false }), []);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "yarn" }), ["-W"]);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "yarn", berry: true }), []);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "yarn", pkgWorkspaces: false }), []);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "npm" }), []);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "bun" }), []);
  });

  it("maps package managers to local CLI runners", () => {
    assert.equal(helpers.runnerForPackageManager("pnpm"), "pnpm exec callsign");
    assert.equal(helpers.runnerForPackageManager("yarn"), "yarn callsign");
    assert.equal(helpers.runnerForPackageManager("bun"), "bun run callsign");
    assert.equal(helpers.runnerForPackageManager("npm"), "npx --no -- callsign");
  });

  it("documents all 6 installer flags in --help and exits 0", () => {
    const r = run(process.execPath, [join(repo, "scripts/install-template.mjs"), "--help"]);
    assert.equal(r.status, 0, r.stderr);
    for (const flag of ["--namespace", "--ci", "--no-agents", "--no-setup", "--no-runtime", "--vendor-python"]) {
      assert.match(r.stdout, new RegExp(`${flag}\\b.+\\S`), `expected description for ${flag}`);
    }
  });

  it("lists local spec forms longest-first, so file: forms win over bare paths", () => {
    const forms = helpers.localSpecForms("C:\\tmp\\x\\callsign-cli-1.tgz", "../x/callsign-cli-1.tgz");
    assert.ok(forms.includes("file:C:/tmp/x/callsign-cli-1.tgz"));
    assert.ok(forms.includes("file:../x/callsign-cli-1.tgz"));
    assert.ok(forms.includes("../x/callsign-cli-1.tgz"));
    const lengths = forms.map((f) => f.length);
    assert.deepEqual(lengths, [...lengths].sort((a, b) => b - a));
  });

  it("rewrites a Berry lockfile descriptor and its workspace entry to the URL", () => {
    const url = "https://example.test/callsign-runtime-1.tgz";
    const lock = `"@callsign/runtime@file:C:/tmp/x.tgz::locator=t%40workspace%3A.":\n  resolution: "@callsign/runtime@file:/C%3A/tmp/x.tgz#/C%3A/tmp/x.tgz::hash=036820&locator=t%40workspace%3A."\n  checksum: 10c0/abc123\n\n"t@workspace:.":\n  dependencies:\n    "@callsign/runtime": "file:C:/tmp/x.tgz"\n`;
    const out = helpers.rewriteTextLockfile(lock, "yarn-berry", { name: "@callsign/runtime", url }, helpers.localSpecForms("C:\\tmp\\x.tgz", "../x.tgz"));
    assert.ok(out.includes(`"@callsign/runtime@${url}":`));
    assert.ok(out.includes(`resolution: "@callsign/runtime@${url}"`));
    assert.ok(out.includes(`"@callsign/runtime": "${url}"`));
    assert.ok(!out.includes("@file:"));
    assert.equal(helpers.findYarnBerryChecksum(out, `"@callsign/runtime@${url}"`), "10c0/abc123");
  });

  it("rewrites pnpm, Classic Yarn and Bun lockfile specs to the URL", () => {
    const url = "https://example.test/callsign-runtime-1.tgz";
    const forms = helpers.localSpecForms("C:\\tmp\\x.tgz", "../x.tgz");
    const pnpm = helpers.rewriteTextLockfile("specifier: file:C:/tmp/x.tgz\nversion: file:../x.tgz\ntarball: file:../x.tgz\n", "pnpm", { name: "@callsign/runtime", url }, forms);
    assert.ok(!pnpm.includes("file:") && pnpm.includes(`tarball: ${url}`));
    const classic = helpers.rewriteTextLockfile(`resolved "file:C:/tmp/x.tgz#${sha1(Buffer.from("x"))}"\n`, "yarn-classic", { name: "@callsign/runtime", url }, forms);
    assert.ok(classic.includes(`resolved "${url}#${sha1(Buffer.from("x"))}"`));
    const bun = helpers.rewriteTextLockfile('"@callsign/runtime": "C:/tmp/x.tgz",\n"@callsign/runtime@C:/tmp/x.tgz"\n', "bun", { name: "@callsign/runtime", url }, forms);
    assert.ok(!bun.includes("C:/tmp") && bun.includes(url));
  });

  it("collects npm lockfile specs and integrity", () => {
    const lock = {
      packages: {
        "": { dependencies: { "@callsign/runtime": "file:../x.tgz" } },
        "node_modules/@callsign/runtime": { resolved: "file:../x.tgz", integrity: "sha512-AAA" },
      },
    };
    assert.deepEqual(helpers.npmLockSpecStrings(lock, "@callsign/runtime"), ["file:../x.tgz"]);
    assert.equal(helpers.npmLockIntegrity(lock, "@callsign/runtime"), "sha512-AAA");
    assert.deepEqual(helpers.npmLockIntegrities(lock, "@callsign/runtime"), ["sha512-AAA"]);
    assert.equal(helpers.packageJsonSpec({ devDependencies: { "@callsign/cli": "file:../y.tgz" } }, "@callsign/cli"), "file:../y.tgz");
  });

  it("parses workspace manifests and matches workspace directories", () => {
    assert.deepEqual(helpers.parsePnpmWorkspaceText("packages:\n  - 'apps/*'\n  - \"packages/*\"\n  - '!packages/ignored'\n"), ["apps/*", "packages/*", "!packages/ignored"]);
    assert.deepEqual(
      helpers.matchWorkspaceDirs(["apps/web", "packages/api", "packages/ignored", "tools/cli"], ["apps/*", "packages/*", "!packages/ignored"]),
      ["apps/web", "packages/api"],
    );
    const parsedRush = JSON.parse(helpers.stripJsoncComments("// comment\n{ \"projects\": [{ \"projectFolder\": \"apps/api\" },] }\n"));
    assert.deepEqual(parsedRush.projects, [{ projectFolder: "apps/api" }]);
  });

  it("plans pnpm workspace runtime installs with package-name filters and per-directory fallbacks", () => {
    const tgz = "C:\\Users\\My User\\Temp\\callsign-runtime-0.7.0.tgz";
    const namedPlan = helpers.pnpmWorkspaceAddPlan(
      [
        { dir: "packages/api", name: "@acme/api" },
        { dir: "packages/web", name: "@acme/web" },
      ],
      tgz,
      true,
    );
    assert.deepEqual(namedPlan, [
      { cwd: null, args: ["--filter", "@acme/api", "--filter", "@acme/web", "add", tgz] },
    ]);
    const winPrepared = helpers.prepareSpawn("pnpm", namedPlan[0].args, { platform: "win32", windowsShell: true });
    assert.deepEqual(winPrepared.argv, ["--filter", "@acme/api", "--filter", "@acme/web", "add", `"${tgz}"`]);

    const mixedPlan = helpers.pnpmWorkspaceAddPlan(
      [
        { dir: "packages/api", name: "@acme/api" },
        { dir: "packages/unnamed", name: null },
        { dir: "packages/dup-a", name: "dup" },
        { dir: "packages/dup-b", name: "dup" },
      ],
      tgz,
      true,
    );
    assert.deepEqual(mixedPlan, [
      { cwd: null, args: ["--filter", "@acme/api", "add", tgz] },
      { cwd: "packages/unnamed", args: ["add", tgz] },
      { cwd: "packages/dup-a", args: ["add", tgz] },
      { cwd: "packages/dup-b", args: ["add", tgz] },
    ]);

    const nonPnpmWsPlan = helpers.pnpmWorkspaceAddPlan(
      [{ dir: "packages/api", name: "@acme/api" }],
      tgz,
      false,
    );
    assert.deepEqual(nonPnpmWsPlan, [{ cwd: "packages/api", args: ["add", tgz] }]);
  });

  it("detects Java, Kotlin, C#, PHP, and Ruby manifests and formats runtime guidance", () => {
    assert.deepEqual(helpers.detectManualRuntimeIds(["pom.xml", "src/Main.java"]), ["java"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["build.gradle.kts", "src/Main.kt"]), ["kotlin"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["build.gradle.kts", "src/Main.java", "src/Extra.kt"]), ["java", "kotlin"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["App/App.csproj", "App/Program.cs"]), ["csharp"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["composer.json", "src/app.php"]), ["php"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["Gemfile", "lib/app.rb"]), ["ruby"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["package.json", "src/index.ts"]), []);

    const guidance = helpers.manualRuntimeGuidance(["java", "csharp", "php", "ruby"]).join("\n");
    assert.ok(guidance.includes("runtimes/jvm") && guidance.includes("mvn install"));
    assert.ok(guidance.includes("runtimes/dotnet") && guidance.includes("ProjectReference"));
    assert.ok(guidance.includes("runtimes/php") && guidance.includes("Composer `path` repository"));
    assert.ok(guidance.includes("runtimes/ruby") && guidance.includes("gem build"));
    assert.ok(guidance.includes("node .callsign/cli/callsign.js generate"));
  });
});

describe("install-template end to end (fake release, local server)", () => {
  const tarballs = {};
  let server;
  let base;
  let installer;

  function packFake(short, files) {
    const src = tempDir("callsign-fake-pkg-");
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(join(src, dirname(rel)), { recursive: true });
      writeFileSync(join(src, rel), content);
    }
    writeFileSync(
      join(src, "package.json"),
      JSON.stringify({ name: `@callsign/${short}`, version, type: "module", main: "index.js" }),
    );
    const dest = tempDir("callsign-fake-out-");
    const r = run("npm", ["pack", src, "--silent", "--pack-destination", dest]);
    assert.equal(r.status, 0, `npm pack failed: ${r.stderr}`);
    const file = `callsign-${short}-${version}.tgz`;
    return readFileSync(join(dest, file));
  }

  before(() => {
    tarballs.runtime = packFake("runtime", { "index.js": "export const x = 1;\n" });
    tarballs.cli = packFake("cli", {
      "index.js": "export const y = 2;\n",
      "dist/bin.js": "#!/usr/bin/env node\nconsole.log('fake callsign setup');\n",
    });
    tarballs.python = Buffer.from("fake-callsign-python-wheel-bytes");
    server = createServer((req, res) => {
      const file = decodeURIComponent(new URL(req.url, "http://x").pathname).split("/").pop();
      const n = (counts.get(file) ?? 0) + 1;
      counts.set(file, n);
      const good = file.includes("runtime") && file.endsWith(".tgz")
        ? tarballs.runtime
        : file.includes("cli") && file.endsWith(".tgz")
          ? tarballs.cli
          : file.endsWith(".whl")
            ? tarballs.python
            : null;
      if (!good) return res.writeHead(404).end();
      const body = tamperAfterFirst && n > 1 ? Buffer.alloc(10, 88) : good;
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length });
      res.end(body);
    });
    return new Promise((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise()));
  });

  after(() => {
    server?.close();
    dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  function renderInstaller() {
    const port = server.address().port;
    base = `http://127.0.0.1:${port}`;
    const template = readFileSync(join(repo, "scripts/install-template.mjs"), "utf8");
    const rendered = template
      .replaceAll("__VERSION__", version)
      .replaceAll("__BASE__", base)
      .replaceAll("__RUNTIME_SHA__", sha256(tarballs.runtime))
      .replaceAll("__CLI_SHA__", sha256(tarballs.cli))
      .replaceAll("__PYTHON_WHEEL__", `callsign_runtime-${version}-py3-none-any.whl`)
      .replaceAll("__PYTHON_WHEEL_SHA__", sha256(tarballs.python));
    installer = join(tempDir("callsign-installer-"), "callsign-install.mjs");
    writeFileSync(installer, rendered);
    return {
      runtime: `${base}/callsign-runtime-${version}.tgz`,
      cli: `${base}/callsign-cli-${version}.tgz`,
    };
  }

  // Async on purpose: the server lives in this process, so a synchronous spawn would block it.
  function spawnAsync(cmd, argv, opts) {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(cmd, argv, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill(), 180_000);
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolvePromise({ status: code, stdout, stderr });
      });
    });
  }

  async function runInstaller(pm) {
    const urls = renderInstaller();
    counts.clear();
    tamperAfterFirst = true; // any second fetch of a tarball gets garbage
    const project = tempDir("callsign-project-");
    const pkg = { name: "t", version: "1.0.0", private: true };
    if (pm === "pnpm") writeFileSync(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(project, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    // A spaced TMPDIR puts the installer's downloaded tarballs under a path with spaces,
    // which the Windows shell spawn must survive.
    const spacedTmp = tempDir("callsign spaced tmp-");
    const r = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: { ...process.env, TEMP: spacedTmp, TMP: spacedTmp, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    });
    tamperAfterFirst = false;
    assert.equal(r.status, 0, `installer failed (${pm}):\n${r.stdout}\n${r.stderr}`);
    // The verified copies were installed: each tarball was downloaded exactly once.
    assert.equal(counts.get(`callsign-runtime-${version}.tgz`), 1, "runtime fetched more than once");
    assert.equal(counts.get(`callsign-cli-${version}.tgz`), 1, "cli fetched more than once");
    const written = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    assert.equal(written.dependencies["@callsign/runtime"], urls.runtime);
    assert.equal(written.devDependencies["@callsign/cli"], urls.cli);
    const installed = JSON.parse(readFileSync(join(project, "node_modules/@callsign/runtime/package.json"), "utf8"));
    assert.equal(installed.version, version);
    return { project, urls, stdout: r.stdout };
  }

  it("npm: installs the verified tarballs and pins the URLs with their integrity", async () => {
    const { project, urls, stdout } = await runInstaller("npm");
    assert.match(stdout, /run `npx --no -- callsign setup`/);
    const lock = JSON.parse(readFileSync(join(project, "package-lock.json"), "utf8"));
    for (const [name, key] of [["@callsign/runtime", "runtime"], ["@callsign/cli", "cli"]]) {
      const entry = lock.packages[`node_modules/${name}`];
      assert.equal(entry.resolved, urls[key], `${name} resolved`);
      assert.equal(entry.integrity, sha512(tarballs[key]), `${name} integrity`);
    }
  });

  it("pnpm: installs the verified tarballs and pins the URLs with their integrity", async (t) => {
    const check = run("pnpm", ["--version"]);
    if (check.status !== 0) return t.skip("pnpm not available");
    const { project, urls, stdout } = await runInstaller("pnpm");
    assert.match(stdout, /run `pnpm exec callsign setup`/);
    const lock = readFileSync(join(project, "pnpm-lock.yaml"), "utf8");
    for (const key of ["runtime", "cli"]) {
      assert.ok(lock.includes(`tarball: ${urls[key]}`), `pnpm-lock tarball for ${key}`);
      assert.ok(lock.includes(`integrity: ${sha512(tarballs[key])}`), `pnpm-lock integrity for ${key}`);
    }
    assert.ok(!/(?<![\w])file:/.test(lock), `pnpm-lock has no file: spec left, got:\n${lock.split("\n").filter((l) => /(?<![\w])file:/.test(l)).join("\n")}`);
  });

  async function runWorkspaceInstaller(pm) {
    const urls = renderInstaller();
    counts.clear();
    tamperAfterFirst = true;
    const project = tempDir(`callsign-ws-${pm}-`);
    const rootPkg = {
      name: "mono-root",
      version: "1.0.0",
      private: true,
      ...(pm === "npm" ? { workspaces: ["packages/*"] } : {}),
    };
    writeFileSync(join(project, "package.json"), JSON.stringify(rootPkg, null, 2) + "\n");
    if (pm === "pnpm") {
      writeFileSync(join(project, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
      writeFileSync(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    }
    for (const name of ["api", "web"]) {
      const dir = join(project, "packages", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: `@acme/${name}`, version: "1.0.0", private: true }, null, 2) + "\n");
    }
    const spacedTmp = tempDir("callsign spaced ws tmp-");
    const r = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: { ...process.env, TEMP: spacedTmp, TMP: spacedTmp, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    });
    tamperAfterFirst = false;
    assert.equal(r.status, 0, `workspace installer failed (${pm}):\n${r.stdout}\n${r.stderr}`);
    assert.equal(counts.get(`callsign-runtime-${version}.tgz`), 1, "runtime fetched more than once");
    assert.equal(counts.get(`callsign-cli-${version}.tgz`), 1, "cli fetched more than once");

    const writtenRoot = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    assert.equal(writtenRoot.devDependencies["@callsign/cli"], urls.cli);
    assert.equal(writtenRoot.dependencies?.["@callsign/runtime"], undefined, "runtime should not be installed at workspace root");

    for (const name of ["api", "web"]) {
      const pkg = JSON.parse(readFileSync(join(project, "packages", name, "package.json"), "utf8"));
      assert.equal(pkg.dependencies["@callsign/runtime"], urls.runtime, `${name} should have @callsign/runtime`);
    }
    return { project, urls };
  }

  it("npm workspace: installs @callsign/cli at root and @callsign/runtime in workspace packages with rewritten URLs and integrity", async () => {
    const { project, urls } = await runWorkspaceInstaller("npm");
    const lock = JSON.parse(readFileSync(join(project, "package-lock.json"), "utf8"));
    for (const [name, key] of [["@callsign/runtime", "runtime"], ["@callsign/cli", "cli"]]) {
      const entry = lock.packages[`node_modules/${name}`];
      assert.equal(entry.resolved, urls[key], `${name} resolved`);
      assert.equal(entry.integrity, sha512(tarballs[key]), `${name} integrity`);
    }
  });

  it("pnpm workspace: installs @callsign/cli at root and @callsign/runtime in workspace packages with rewritten URLs and integrity", async (t) => {
    const check = run("pnpm", ["--version"]);
    if (check.status !== 0) return t.skip("pnpm not available");
    const { project, urls } = await runWorkspaceInstaller("pnpm");
    const lock = readFileSync(join(project, "pnpm-lock.yaml"), "utf8");
    for (const key of ["runtime", "cli"]) {
      assert.ok(lock.includes(`tarball: ${urls[key]}`), `pnpm-lock tarball for ${key}`);
      assert.ok(lock.includes(`integrity: ${sha512(tarballs[key])}`), `pnpm-lock integrity for ${key}`);
    }
    assert.ok(!/(?<![\w])file:/.test(lock), `pnpm-lock has no file: spec left, got:\n${lock.split("\n").filter((l) => /(?<![\w])file:/.test(l)).join("\n")}`);
  });

  it("workspace rollback: restores root and package manifests unchanged when install fails", async () => {
    renderInstaller();
    const project = tempDir("callsign-ws-rollback-");
    const rootPkgText = JSON.stringify({ name: "mono-rb", version: "1.0.0", private: true, workspaces: ["packages/*"] }, null, 2) + "\n";
    const apiPkgText = JSON.stringify({ name: "@acme/api", version: "1.0.0", private: true }, null, 2) + "\n";
    writeFileSync(join(project, "package.json"), rootPkgText);
    // Use bun.lockb (binary lockfile) to force a deterministic post-install rewrite error and trigger rollback.
    writeFileSync(join(project, "bun.lockb"), Buffer.from("fake-binary-lock"));
    mkdirSync(join(project, "packages", "api"), { recursive: true });
    writeFileSync(join(project, "packages", "api", "package.json"), apiPkgText);

    const r = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: { ...process.env, PATH: "" }, // force package manager spawn failure so rollback runs deterministically
    });
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(join(project, "package.json"), "utf8"), rootPkgText);
    assert.equal(readFileSync(join(project, "packages", "api", "package.json"), "utf8"), apiPkgText);
  });

  it("uv: preserves spaced project, virtualenv, and wheel paths when invoking uv", async () => {
    renderInstaller();
    counts.clear();
    const project = tempDir("callsign spaced project-");
    const spacedTmp = tempDir("callsign spaced tmp-");
    const binDir = tempDir("callsign spaced bin-");
    const logFile = join(binDir, "uv-args.json");

    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "spaced-py", version: "1.0.0", private: true }, null, 2) + "\n");
    writeFileSync(join(project, "pyproject.toml"), '[project]\nname = "spaced-py"\nversion = "0.1.0"\n');

    const venvSub = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
    const venvPy = join(project, ".venv", ...venvSub);
    mkdirSync(dirname(venvPy), { recursive: true });
    writeFileSync(venvPy, "");

    const uvScript = join(binDir, "fake-uv.mjs");
    writeFileSync(
      uvScript,
      [
        'import { writeFileSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version") { console.log("uv 0.5.0"); process.exit(0); }',
        'writeFileSync(process.env.FAKE_UV_LOG, JSON.stringify(args));',
        'process.exit(0);',
      ].join("\n") + "\n",
    );

    if (process.platform === "win32") {
      writeFileSync(join(binDir, "uv.cmd"), `@echo off\r\n"${process.execPath}" "${uvScript}" %*\r\n`);
    } else {
      const uvBin = join(binDir, "uv");
      writeFileSync(uvBin, `#!/bin/sh\nexec "${process.execPath}" "${uvScript}" "$@"\n`);
      chmodSync(uvBin, 0o755);
    }

    const uvEnv = { ...process.env };
    for (const k of Object.keys(uvEnv)) {
      if (k.toUpperCase() === "PATH") delete uvEnv[k];
    }
    const r = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: {
        ...uvEnv,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        FAKE_UV_LOG: logFile,
        TEMP: spacedTmp,
        TMP: spacedTmp,
        TMPDIR: spacedTmp,
        npm_config_audit: "false",
        npm_config_fund: "false",
        npm_config_update_notifier: "false",
      },
    });
    assert.equal(r.status, 0, `installer failed in spaced directory:\n${r.stdout}\n${r.stderr}`);
    const uvArgs = JSON.parse(readFileSync(logFile, "utf8"));
    assert.equal(uvArgs[0], "pip");
    assert.equal(uvArgs[1], "install");
    assert.equal(uvArgs[2], "--no-deps");
    assert.equal(uvArgs[3], "--python");
    assert.equal(uvArgs[4], venvPy);
    assert.ok(uvArgs[4].includes(" "), "venvPy should contain spaces");
    assert.ok(uvArgs[5].endsWith(`callsign_runtime-${version}-py3-none-any.whl`), `unexpected wheel arg: ${uvArgs[5]}`);
    assert.ok(uvArgs[5].includes(" "), "wheelPath should contain spaces");
  });

  it("non-JS (Java): installs @callsign/cli into .callsign/cli/ and prints manual runtime guidance", async () => {
    renderInstaller();
    counts.clear();
    const project = tempDir("callsign-java-project-");
    writeFileSync(join(project, "pom.xml"), "<project></project>\n");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src/Main.java"), 'public class Main { void f() { throw new RuntimeException("x"); } }\n');
    const r = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    });
    assert.equal(r.status, 0, `installer failed:\n${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes("Installed @callsign/cli into .callsign/cli/"));
    assert.ok(r.stdout.includes("Java runtime:") && r.stdout.includes("runtimes/jvm"));
    assert.ok(r.stdout.includes("node .callsign/cli/callsign.js generate"));
  });
});
