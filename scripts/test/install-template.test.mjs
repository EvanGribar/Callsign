import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildPythonWheel } from "../python-wheel.mjs";
import { bundleCli, stripRuntimeDependencies } from "../bundle-cli.mjs";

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
    `${text.slice(start, end)}\nreturn { isSupportedNodeVersion, quoteWindowsShellArg, prepareSpawn, toPosix, localSpecForms, escapeJsonStringContent, yarnMajorFromVersion, isBerryYarnLockText, workspaceRootFlagFor, pnpmWorkspaceAddPlan, runnerForPackageManager, packageJsonSpec, npmLockSpecStrings, npmLockIntegrity, npmLockIntegrities, parsePnpmWorkspaceText, stripJsoncComments, matchWorkspaceDirs, findYarnBerryChecksum, rewriteTextLockfile, pnpmFileSpecPattern, detectManualRuntimeIds, manualRuntimeGuidance, inspectGoMod };`,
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

    const winCmdShim = helpers.prepareSpawn("C:\\My Tmp\\go.cmd", ["get", "github.com/EvanGribar/Callsign/runtimes/go/callsign@v0.6.1"], {
      platform: "win32",
    });
    assert.equal(winCmdShim.cmd, '"C:\\My Tmp\\go.cmd"');
    assert.deepEqual(winCmdShim.argv, ["get", "github.com/EvanGribar/Callsign/runtimes/go/callsign@v0.6.1"]);
    assert.deepEqual(winCmdShim.options, { shell: true });
  });

  it("enables windowsShell for all goBin spawnCommand calls in installGoRuntime", () => {
    const goCalls = text.match(/spawnCommand\(goBin,[^\n]+/g) ?? [];
    assert.ok(goCalls.length >= 3, `expected at least 3 goBin spawnCommand calls, found ${goCalls.length}`);
    for (const call of goCalls) {
      assert.ok(call.includes("windowsShell: true"), `expected windowsShell: true in: ${call}`);
    }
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
    const r = run(process.execPath, [join(repo, "scripts/install-template.mjs"), "--help"], { shell: false });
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
    const lock = `"@callsign-dev/runtime@file:C:/tmp/x.tgz::locator=t%40workspace%3A.":\n  resolution: "@callsign-dev/runtime@file:/C%3A/tmp/x.tgz#/C%3A/tmp/x.tgz::hash=036820&locator=t%40workspace%3A."\n  checksum: 10c0/abc123\n\n"t@workspace:.":\n  dependencies:\n    "@callsign-dev/runtime": "file:C:/tmp/x.tgz"\n`;
    const out = helpers.rewriteTextLockfile(lock, "yarn-berry", { name: "@callsign-dev/runtime", url }, helpers.localSpecForms("C:\\tmp\\x.tgz", "../x.tgz"));
    assert.ok(out.includes(`"@callsign-dev/runtime@${url}":`));
    assert.ok(out.includes(`resolution: "@callsign-dev/runtime@${url}"`));
    assert.ok(out.includes(`"@callsign-dev/runtime": "${url}"`));
    assert.ok(!out.includes("@file:"));
    assert.equal(helpers.findYarnBerryChecksum(out, `"@callsign-dev/runtime@${url}"`), "10c0/abc123");
  });

  it("rewrites pnpm, Classic Yarn and Bun lockfile specs to the URL", () => {
    const url = "https://example.test/callsign-runtime-1.tgz";
    const forms = helpers.localSpecForms("C:\\tmp\\x.tgz", "../x.tgz");
    const pnpm = helpers.rewriteTextLockfile("specifier: file:C:/tmp/x.tgz\nversion: file:../x.tgz\ntarball: file:../x.tgz\n", "pnpm", { name: "@callsign-dev/runtime", url }, forms);
    assert.ok(!pnpm.includes("file:") && pnpm.includes(`tarball: ${url}`));
    const classic = helpers.rewriteTextLockfile(`resolved "file:C:/tmp/x.tgz#${sha1(Buffer.from("x"))}"\n`, "yarn-classic", { name: "@callsign-dev/runtime", url }, forms);
    assert.ok(classic.includes(`resolved "${url}#${sha1(Buffer.from("x"))}"`));
    const bun = helpers.rewriteTextLockfile('"@callsign-dev/runtime": "C:/tmp/x.tgz",\n"@callsign-dev/runtime@C:/tmp/x.tgz"\n', "bun", { name: "@callsign-dev/runtime", url }, forms);
    assert.ok(!bun.includes("C:/tmp") && bun.includes(url));
  });

  it("rewrites pnpm file: paths that reach the tarball through another spelling (Windows short names)", () => {
    const url = "https://example.test/callsign-runtime-0.6.0.tgz";
    const localPath = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\spaced tmp\\callsign-runtime-0.6.0.tgz";
    const p = "file:../../../../../RUNNER~1/AppData/Local/Temp/spaced tmp/callsign-runtime-0.6.0.tgz";
    const other = "file:../../tmp/callsign-runtime-0.6.0.tgz.bak";
    const lock = [
      `        version: ${p}`,
      `  '@callsign-dev/runtime@${p}':`,
      `    resolution: {integrity: sha512-AAA==, tarball: ${p}}`,
      `  '@callsign-dev/runtime@${p}': {}`,
      `        version: ${other}`,
      "",
    ].join("\n");
    const out = helpers.rewriteTextLockfile(lock, "pnpm", { name: "@callsign-dev/runtime", url, localPath }, []);
    assert.ok(out.includes(`tarball: ${url}}`), out);
    assert.ok(out.includes(`'@callsign-dev/runtime@${url}':`), out);
    assert.ok(out.includes(other), "a different file name is left alone");
    assert.ok(!helpers.pnpmFileSpecPattern(localPath).test(out));
  });

  it("rewrites npm lockfile specs longest-first so a relative file: path is not corrupted", () => {
    const url = "https://example.test/callsign-cli-1.0.2.tgz";
    const localPath = "/var/folders/x/T/scratch/callsign-cli-1.0.2.tgz";
    const relative = `file:../../../../private${localPath}`;
    const lock = JSON.stringify({
      packages: {
        "": { dependencies: { "@callsign-dev/cli": localPath } },
        "node_modules/@callsign-dev/cli": { version: "1.0.2", resolved: relative, integrity: "sha512-AAA" },
      },
    });
    const out = helpers.rewriteTextLockfile(lock, "npm", { name: "@callsign-dev/cli", url, specs: [localPath, relative] }, []);
    const parsed = JSON.parse(out);
    assert.equal(parsed.packages[""].dependencies["@callsign-dev/cli"], url);
    assert.equal(parsed.packages["node_modules/@callsign-dev/cli"].resolved, url);
    assert.deepEqual(helpers.npmLockSpecStrings(parsed, "@callsign-dev/cli"), [url]);
  });

  it("collects npm lockfile specs and integrity", () => {
    const lock = {
      packages: {
        "": { dependencies: { "@callsign-dev/runtime": "file:../x.tgz" } },
        "node_modules/@callsign-dev/runtime": { resolved: "file:../x.tgz", integrity: "sha512-AAA" },
      },
    };
    assert.deepEqual(helpers.npmLockSpecStrings(lock, "@callsign-dev/runtime"), ["file:../x.tgz"]);
    assert.equal(helpers.npmLockIntegrity(lock, "@callsign-dev/runtime"), "sha512-AAA");
    assert.deepEqual(helpers.npmLockIntegrities(lock, "@callsign-dev/runtime"), ["sha512-AAA"]);
    assert.equal(helpers.packageJsonSpec({ devDependencies: { "@callsign-dev/cli": "file:../y.tgz" } }, "@callsign-dev/cli"), "file:../y.tgz");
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

  it("inspects go.mod require and replace directives across single-line and block forms", () => {
    const mod = "github.com/EvanGribar/Callsign/runtimes/go/callsign";
    assert.deepEqual(helpers.inspectGoMod("module app\n\ngo 1.24\n", mod), {
      requiredVersion: null,
      replaceTarget: null,
    });
    assert.deepEqual(
      helpers.inspectGoMod(`module app\n\nrequire ${mod} v0.5.0 // indirect\n`, mod),
      { requiredVersion: "v0.5.0", replaceTarget: null },
    );
    assert.deepEqual(
      helpers.inspectGoMod(
        `module app\n\nrequire (\n\tgithub.com/other/pkg v1.0.0\n\t${mod} v0.6.0\n)\n\nreplace (\n\t${mod} v0.0.0 => "../local callsign"\n)\n`,
        mod,
      ),
      { requiredVersion: "v0.6.0", replaceTarget: "../local callsign" },
    );
    assert.deepEqual(
      helpers.inspectGoMod(`module app\n\nreplace ${mod} => /opt/callsign\n`, mod),
      { requiredVersion: null, replaceTarget: "/opt/callsign" },
    );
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
      JSON.stringify({ name: `@callsign-dev/${short}`, version, type: "module", main: "index.js" }),
    );
    const dest = tempDir("callsign-fake-out-");
    const r = run("npm", ["pack", src, "--silent", "--pack-destination", dest]);
    assert.equal(r.status, 0, `npm pack failed: ${r.stderr}`);
    const file = `callsign-dev-${short}-${version}.tgz`;
    return readFileSync(join(dest, file));
  }

  before(() => {
    tarballs.runtime = packFake("runtime", { "index.js": "export const x = 1;\n" });
    tarballs.cli = packFake("cli", {
      "index.js": "export const y = 2;\n",
      "dist/bin.js": "#!/usr/bin/env node\nconsole.log('fake callsign setup');\n",
    });
    tarballs.python = buildPythonWheel(repo, version);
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
    assert.equal(written.dependencies["@callsign-dev/runtime"], urls.runtime);
    assert.equal(written.devDependencies["@callsign-dev/cli"], urls.cli);
    const installed = JSON.parse(readFileSync(join(project, "node_modules/@callsign-dev/runtime/package.json"), "utf8"));
    assert.equal(installed.version, version);
    return { project, urls, stdout: r.stdout };
  }

  it("npm: installs the verified tarballs and pins the URLs with their integrity", async () => {
    const { project, urls, stdout } = await runInstaller("npm");
    assert.match(stdout, /run `npx --no -- callsign setup`/);
    const lock = JSON.parse(readFileSync(join(project, "package-lock.json"), "utf8"));
    for (const [name, key] of [["@callsign-dev/runtime", "runtime"], ["@callsign-dev/cli", "cli"]]) {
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
    assert.equal(writtenRoot.devDependencies["@callsign-dev/cli"], urls.cli);
    assert.equal(writtenRoot.dependencies?.["@callsign-dev/runtime"], undefined, "runtime should not be installed at workspace root");

    for (const name of ["api", "web"]) {
      const pkg = JSON.parse(readFileSync(join(project, "packages", name, "package.json"), "utf8"));
      assert.equal(pkg.dependencies["@callsign-dev/runtime"], urls.runtime, `${name} should have @callsign-dev/runtime`);
    }
    return { project, urls };
  }

  it("npm workspace: installs @callsign-dev/cli at root and @callsign-dev/runtime in workspace packages with rewritten URLs and integrity", async () => {
    const { project, urls } = await runWorkspaceInstaller("npm");
    const lock = JSON.parse(readFileSync(join(project, "package-lock.json"), "utf8"));
    for (const [name, key] of [["@callsign-dev/runtime", "runtime"], ["@callsign-dev/cli", "cli"]]) {
      const entry = lock.packages[`node_modules/${name}`];
      assert.equal(entry.resolved, urls[key], `${name} resolved`);
      assert.equal(entry.integrity, sha512(tarballs[key]), `${name} integrity`);
    }
  });

  it("pnpm workspace: installs @callsign-dev/cli at root and @callsign-dev/runtime in workspace packages with rewritten URLs and integrity", async (t) => {
    const check = run("pnpm", ["--version"]);
    if (check.status !== 0) return t.skip("pnpm not available");
    const { project, urls } = await runWorkspaceInstaller("pnpm");
    const lock = readFileSync(join(project, "pnpm-lock.yaml"), "utf8");
    for (const key of ["runtime", "cli"]) {
      assert.ok(lock.includes(`tarball: ${urls[key]}`), `pnpm-lock tarball for ${key}, got:\n${lock}`);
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
    // process.cwd() resolves symlinks (on macOS /var -> /private/var), so compare with the real path.
    const venvPy = join(realpathSync(project), ".venv", ...venvSub);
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

  it("non-JS (Java): installs @callsign-dev/cli into .callsign/cli/ and prints manual runtime guidance", async () => {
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
    assert.ok(r.stdout.includes("Installed @callsign-dev/cli into .callsign/cli/"));
    assert.ok(r.stdout.includes("Java runtime:") && r.stdout.includes("runtimes/jvm"));
    assert.ok(r.stdout.includes("node .callsign/cli/callsign.js generate"));
  });

  it("non-JS (.callsign/cli): failed upgrade preserves existing working CLI and cleans up staging dir", async () => {
    renderInstaller();
    counts.clear();
    const project = tempDir("callsign-cli-rollback-");
    writeFileSync(join(project, "pom.xml"), "<project></project>\n");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src/Main.java"), 'public class Main { void f() { throw new RuntimeException("x"); } }\n');

    const baseEnv = { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" };
    const first = await spawnAsync(process.execPath, [installer, "--no-setup"], { cwd: project, env: baseEnv });
    assert.equal(first.status, 0, `initial install failed:\n${first.stdout}\n${first.stderr}`);

    // Mark the existing .callsign/cli installation so we can verify it survived untouched.
    const markerPath = join(project, ".callsign/cli/prior-install.txt");
    writeFileSync(markerPath, "prior-ok\n");
    const runPrior = run(process.execPath, [join(project, ".callsign/cli/callsign.js")], { cwd: project, shell: false });
    assert.equal(runPrior.status, 0);
    assert.ok(runPrior.stdout.includes("fake callsign setup"));

    // Put a failing npm shim first on PATH to force an error inside installLocalCli.
    const binDir = tempDir("callsign-fail-npm-");
    if (process.platform === "win32") {
      writeFileSync(join(binDir, "npm.cmd"), "@echo off\r\necho simulated npm failure 1>&2\r\nexit /b 1\r\n");
    } else {
      const npmShim = join(binDir, "npm");
      writeFileSync(npmShim, "#!/bin/sh\necho simulated npm failure >&2\nexit 1\n");
      chmodSync(npmShim, 0o755);
    }
    const failEnv = { ...baseEnv };
    for (const k of Object.keys(failEnv)) {
      if (k.toUpperCase() === "PATH") delete failEnv[k];
    }
    const second = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: { ...failEnv, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
    });
    assert.notEqual(second.status, 0, "expected installer to fail when npm fails");

    // Existing .callsign/cli must still be intact, runnable, and free of staging/backup leftovers.
    assert.equal(readFileSync(markerPath, "utf8"), "prior-ok\n");
    const runAfter = run(process.execPath, [join(project, ".callsign/cli/callsign.js")], { cwd: project, shell: false });
    assert.equal(runAfter.status, 0);
    assert.ok(runAfter.stdout.includes("fake callsign setup"));
    const callsignEntries = readdirSync(join(project, ".callsign"));
    assert.deepEqual(callsignEntries, ["cli"]);

    // Now re-run with real npm: atomic swap replaces the old .callsign/cli cleanly.
    const third = await spawnAsync(process.execPath, [installer, "--no-setup"], { cwd: project, env: baseEnv });
    assert.equal(third.status, 0, `upgrade install failed:\n${third.stdout}\n${third.stderr}`);
    assert.equal(existsSync(markerPath), false, "stale marker from prior install should be replaced");
    assert.deepEqual(readdirSync(join(project, ".callsign")), ["cli"]);
    const runUpgraded = run(process.execPath, [join(project, ".callsign/cli/callsign.js")], { cwd: project, shell: false });
    assert.equal(runUpgraded.status, 0);
  });

  it("Go: upgrades older go.mod pin, skips when already current, and restores snapshot on failure", async () => {
    renderInstaller();
    counts.clear();
    const goMod = "github.com/EvanGribar/Callsign/runtimes/go/callsign";
    const project = tempDir("callsign-go-upgrade-");
    const binDir = tempDir("callsign-fake-go-");
    const logFile = join(binDir, "go-calls.json");

    const fakeGoScript = join(binDir, "fake-go.mjs");
    writeFileSync(
      fakeGoScript,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        'if (args[0] === "version") { console.log("go version go1.24.0"); process.exit(0); }',
        'const logPath = process.env.FAKE_GO_LOG;',
        'const calls = existsSync(logPath) ? JSON.parse(readFileSync(logPath, "utf8")) : [];',
        'calls.push(args);',
        'writeFileSync(logPath, JSON.stringify(calls));',
        'if (process.env.FAKE_GO_FAIL === "1") {',
        '  writeFileSync("go.mod", "CORRUPTED\\n");',
        '  writeFileSync("go.sum", "CORRUPTED-SUM\\n");',
        '  process.exit(1);',
        '}',
        'if (args[0] === "get" && args[1]) {',
        '  const [mod, ver] = args[1].split("@");',
        '  const cur = readFileSync("go.mod", "utf8");',
        '  const next = cur.includes(mod) ? cur.replace(new RegExp(mod.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&") + "\\\\s+\\\\S+"), `${mod} ${ver}`) : `${cur}\\nrequire ${mod} ${ver}\\n`;',
        '  writeFileSync("go.mod", next);',
        '  process.exit(0);',
        '}',
        'process.exit(0);',
      ].join("\n") + "\n",
    );
    let fakeGoBin;
    if (process.platform === "win32") {
      fakeGoBin = join(binDir, "go.cmd");
      writeFileSync(fakeGoBin, `@echo off\r\n"${process.execPath}" "${fakeGoScript}" %*\r\n`);
    } else {
      fakeGoBin = join(binDir, "go");
      writeFileSync(fakeGoBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeGoScript}" "$@"\n`);
      chmodSync(fakeGoBin, 0o755);
    }

    const oldMod = `module example.com/app\n\ngo 1.24\n\nrequire ${goMod} v0.5.0\n`;
    const oldSum = `${goMod} v0.5.0 h1:old=\n`;
    writeFileSync(join(project, "go.mod"), oldMod);
    writeFileSync(join(project, "go.sum"), oldSum);

    const baseEnv = {
      ...process.env,
      CALLSIGN_GO: fakeGoBin,
      FAKE_GO_LOG: logFile,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    };

    // 1. Failing `go get` must restore go.mod and go.sum unchanged.
    const failRun = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: { ...baseEnv, FAKE_GO_FAIL: "1" },
    });
    assert.equal(failRun.status, 0, `installer failed:\n${failRun.stdout}\n${failRun.stderr}`);
    assert.equal(readFileSync(join(project, "go.mod"), "utf8"), oldMod);
    assert.equal(readFileSync(join(project, "go.sum"), "utf8"), oldSum);
    assert.ok(failRun.stdout.includes("restored go.mod and go.sum unchanged"));

    // 2. Successful re-run upgrades go.mod from v0.5.0 to v${version}.
    const upgradeRun = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: baseEnv,
    });
    assert.equal(upgradeRun.status, 0, `installer failed:\n${upgradeRun.stdout}\n${upgradeRun.stderr}`);
    assert.ok(readFileSync(join(project, "go.mod"), "utf8").includes(`${goMod} v${version}`));
    const callsAfterUpgrade = JSON.parse(readFileSync(logFile, "utf8"));
    assert.deepEqual(callsAfterUpgrade.at(-1), ["get", `${goMod}@v${version}`]);

    // 3. Re-running when already pinned to v${version} skips `go get`.
    const skipRun = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: baseEnv,
    });
    assert.equal(skipRun.status, 0, `installer failed:\n${skipRun.stdout}\n${skipRun.stderr}`);
    assert.ok(skipRun.stdout.includes(`Go runtime already at ${goMod}@v${version}`));
    assert.equal(JSON.parse(readFileSync(logFile, "utf8")).length, callsAfterUpgrade.length);
  });

  it("Python: atomically updates vendored callsign/__init__.py and leaves custom callsign.py untouched", async () => {
    renderInstaller();
    counts.clear();
    const expectedInit = readFileSync(join(repo, "runtimes/python/src/callsign/__init__.py"), "utf8").replace(/\r\n/g, "\n");
    const baseEnv = { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" };

    // 1. Vendored callsign/__init__.py with stale content is updated automatically on re-run.
    const vendoredProj = tempDir("callsign-py-vendor-");
    mkdirSync(join(vendoredProj, "callsign"), { recursive: true });
    writeFileSync(join(vendoredProj, "callsign/__init__.py"), '__version__ = "0.5.0"\n');

    const first = await spawnAsync(process.execPath, [installer, "--no-setup"], { cwd: vendoredProj, env: baseEnv });
    assert.equal(first.status, 0, `installer failed:\n${first.stdout}\n${first.stderr}`);
    assert.equal(readFileSync(join(vendoredProj, "callsign/__init__.py"), "utf8"), expectedInit);
    assert.ok(first.stdout.includes(`Updated vendored Python runtime at callsign/__init__.py to ${version}.`));
    assert.deepEqual(readdirSync(join(vendoredProj, "callsign")), ["__init__.py"]);

    // 2. Re-running when already up to date reports up-to-date.
    const second = await spawnAsync(process.execPath, [installer, "--no-setup"], { cwd: vendoredProj, env: baseEnv });
    assert.equal(second.status, 0, `installer failed:\n${second.stdout}\n${second.stderr}`);
    assert.ok(second.stdout.includes(`Vendored Python runtime at callsign/__init__.py is already up to date (${version}).`));

    // 3. Custom top-level callsign.py is never overwritten without explicit opt-in.
    const customProj = tempDir("callsign-py-custom-");
    const customContent = "# custom user module\nCUSTOM = True\n";
    writeFileSync(join(customProj, "callsign.py"), customContent);
    const third = await spawnAsync(process.execPath, [installer, "--no-setup"], { cwd: customProj, env: baseEnv });
    assert.equal(third.status, 0, `installer failed:\n${third.stdout}\n${third.stderr}`);
    assert.equal(readFileSync(join(customProj, "callsign.py"), "utf8"), customContent);
    assert.ok(third.stdout.includes("Local callsign.py detected; leaving it unchanged."));
  });
});

describe("install-template multi-language smoke checks (bundled CLI, local server)", () => {
  const cliDistBin = join(repo, "packages/cli/dist/bin.js");
  const hasBuiltCli = existsSync(cliDistBin);
  const tarballs = {};
  const smokeCounts = new Map();
  let tamperFile = null;
  let server;

  before(async () => {
    if (!hasBuiltCli) return;
    // Stage and bundle @callsign-dev/cli inside a temp dir so packages/cli/ is never modified.
    const cliStage = tempDir("callsign-smoke-cli-stage-");
    const packOut = tempDir("callsign-smoke-pack-out-");
    const cliPkgDir = join(repo, "packages/cli");
    await bundleCli(cliPkgDir, join(cliStage, "dist"));
    const cliPkg = stripRuntimeDependencies(JSON.parse(readFileSync(join(cliPkgDir, "package.json"), "utf8")));
    writeFileSync(join(cliStage, "package.json"), JSON.stringify(cliPkg, null, 2) + "\n");
    writeFileSync(join(cliStage, "config.schema.json"), readFileSync(join(cliPkgDir, "config.schema.json")));
    const packResult = run("npm", ["pack", cliStage, "--silent", "--pack-destination", packOut]);
    assert.equal(packResult.status, 0, `npm pack failed: ${packResult.stderr}`);
    tarballs.cli = readFileSync(join(packOut, `callsign-dev-cli-${version}.tgz`));
    tarballs.python = buildPythonWheel(repo, version);

    server = createServer((req, res) => {
      const file = decodeURIComponent(new URL(req.url, "http://x").pathname).split("/").pop();
      smokeCounts.set(file, (smokeCounts.get(file) ?? 0) + 1);
      const good = file === `callsign-cli-${version}.tgz`
        ? tarballs.cli
        : file === `callsign_runtime-${version}-py3-none-any.whl`
          ? tarballs.python
          : null;
      if (!good) return res.writeHead(404).end();
      const body = tamperFile === file ? Buffer.from("tampered-artifact-bytes") : good;
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length });
      res.end(body);
    });
    await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  });

  after(() => {
    server?.close();
  });

  function renderSmokeInstaller() {
    const base = `http://127.0.0.1:${server.address().port}`;
    const template = readFileSync(join(repo, "scripts/install-template.mjs"), "utf8");
    const rendered = template
      .replaceAll("__VERSION__", version)
      .replaceAll("__BASE__", base)
      .replaceAll("__RUNTIME_SHA__", "0".repeat(64))
      .replaceAll("__CLI_SHA__", sha256(tarballs.cli))
      .replaceAll("__PYTHON_WHEEL__", `callsign_runtime-${version}-py3-none-any.whl`)
      .replaceAll("__PYTHON_WHEEL_SHA__", sha256(tarballs.python));
    const path = join(tempDir("callsign-smoke-installer-"), "callsign-install.mjs");
    writeFileSync(path, rendered);
    return path;
  }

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

  function assertNoJsRootPollution(project) {
    assert.equal(existsSync(join(project, "package.json")), false, "repo root must not contain package.json");
    assert.equal(existsSync(join(project, "node_modules")), false, "repo root must not contain node_modules/");
  }

  it("SHA-256 mismatch fails closed on non-JS fixtures without installing anything", async (t) => {
    if (!hasBuiltCli) return t.skip("packages/cli/dist/bin.js not built (run pnpm build first)");
    const installer = renderSmokeInstaller();
    const baseEnv = { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" };

    for (const badFile of [`callsign-cli-${version}.tgz`, `callsign_runtime-${version}-py3-none-any.whl`]) {
      const project = tempDir("callsign-smoke-sha-fail-");
      writeFileSync(join(project, "pyproject.toml"), '[project]\nname = "tamper-test"\nversion = "0.1.0"\n');
      writeFileSync(join(project, "app.py"), 'def f():\n    raise ValueError("boom")\n');

      smokeCounts.clear();
      tamperFile = badFile;
      try {
        const r = await spawnAsync(process.execPath, [installer, "--vendor-python", "--ci", "none", "--no-agents"], {
          cwd: project,
          env: baseEnv,
        });
        assert.notEqual(r.status, 0, `expected non-zero exit for tampered ${badFile}`);
        assert.match(r.stderr, new RegExp(`${badFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} does not match its SHA-256 \\(got [0-9a-f]{64}\\)\\. Nothing was installed\\.`));
      } finally {
        tamperFile = null;
      }

      assertNoJsRootPollution(project);
      assert.equal(existsSync(join(project, ".callsign")), false, `no .callsign/ should be created when ${badFile} fails SHA-256`);
      assert.equal(existsSync(join(project, "callsign")), false, `no vendored callsign/ should be created when ${badFile} fails SHA-256`);
      assert.equal(existsSync(join(project, "callsign.config.json")), false, `no config should be created when ${badFile} fails SHA-256`);
    }
  });

  it("Python fixture: installs .callsign/cli, vendors callsign/__init__.py, keeps root free of JS files, and runs setup", async (t) => {
    if (!hasBuiltCli) return t.skip("packages/cli/dist/bin.js not built (run pnpm build first)");
    const installer = renderSmokeInstaller();
    const project = tempDir("callsign-smoke-py-");
    writeFileSync(join(project, "pyproject.toml"), '[project]\nname = "billing-py"\nversion = "0.1.0"\n');
    writeFileSync(join(project, "app.py"), 'def charge():\n    raise ValueError("missing invoice")\n');

    smokeCounts.clear();
    const r = await spawnAsync(process.execPath, [installer, "--vendor-python", "--ci", "none", "--no-agents"], {
      cwd: project,
      env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    });
    assert.equal(r.status, 0, `Python installer smoke failed:\n${r.stdout}\n${r.stderr}`);
    assert.equal(smokeCounts.get(`callsign-cli-${version}.tgz`), 1, "CLI tarball should be fetched once");
    assert.equal(smokeCounts.get(`callsign_runtime-${version}-py3-none-any.whl`), 1, "Python wheel should be fetched once");

    assertNoJsRootPollution(project);
    assert.equal(existsSync(join(project, ".callsign/cli/callsign.js")), true, ".callsign/cli/callsign.js installed");

    const expectedInit = readFileSync(join(repo, "runtimes/python/src/callsign/__init__.py"), "utf8").replace(/\r\n/g, "\n");
    assert.equal(readFileSync(join(project, "callsign/__init__.py"), "utf8"), expectedInit, "vendored callsign/__init__.py matches source");

    const config = JSON.parse(readFileSync(join(project, "callsign.config.json"), "utf8"));
    assert.equal(config.namespace, "BILLINGPY");

    const appSource = readFileSync(join(project, "app.py"), "utf8");
    assert.match(appSource, /from callsign import identify/, "setup added Python runtime import");
    assert.match(appSource, /identify\(ValueError\("missing invoice"\), "BILLINGPY-/, "setup coded raise site");

    const checkRun = run(process.execPath, [join(project, ".callsign/cli/callsign.js"), "check"], { cwd: project, shell: false });
    assert.equal(checkRun.status, 0, `callsign check failed after setup:\n${checkRun.stdout}\n${checkRun.stderr}`);
  });

  it("Go fixture: installs .callsign/cli, wires go.mod, keeps root free of JS files, and runs setup", async (t) => {
    if (!hasBuiltCli) return t.skip("packages/cli/dist/bin.js not built (run pnpm build first)");
    const installer = renderSmokeInstaller();
    const goModPath = "github.com/EvanGribar/Callsign/runtimes/go/callsign";
    const project = tempDir("callsign-smoke-go-");
    const binDir = tempDir("callsign-smoke-go-bin-");

    const fakeGoScript = join(binDir, "fake-go.mjs");
    writeFileSync(
      fakeGoScript,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        'if (args[0] === "version") { console.log("go version go1.24.0"); process.exit(0); }',
        'if (args[0] === "get" && args[1]) {',
        '  const [mod, ver] = args[1].split("@");',
        '  const cur = readFileSync("go.mod", "utf8");',
        '  writeFileSync("go.mod", `${cur.trimEnd()}\\n\\nrequire ${mod} ${ver}\\n`);',
        '  process.exit(0);',
        '}',
        'process.exit(0);',
      ].join("\n") + "\n",
    );
    let fakeGoBin;
    if (process.platform === "win32") {
      fakeGoBin = join(binDir, "go.cmd");
      writeFileSync(fakeGoBin, `@echo off\r\n"${process.execPath}" "${fakeGoScript}" %*\r\n`);
    } else {
      fakeGoBin = join(binDir, "go");
      writeFileSync(fakeGoBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeGoScript}" "$@"\n`);
      chmodSync(fakeGoBin, 0o755);
    }

    writeFileSync(join(project, "go.mod"), "module example.com/orders-go\n\ngo 1.24\n");
    writeFileSync(
      join(project, "main.go"),
      'package main\n\nimport "errors"\n\nfunc charge() error {\n\treturn errors.New("order missing")\n}\n',
    );

    smokeCounts.clear();
    const r = await spawnAsync(process.execPath, [installer, "--ci", "none", "--no-agents"], {
      cwd: project,
      env: {
        ...process.env,
        CALLSIGN_GO: fakeGoBin,
        npm_config_audit: "false",
        npm_config_fund: "false",
        npm_config_update_notifier: "false",
      },
    });
    assert.equal(r.status, 0, `Go installer smoke failed:\n${r.stdout}\n${r.stderr}`);
    assert.equal(smokeCounts.get(`callsign-cli-${version}.tgz`), 1, "CLI tarball should be fetched once");
    assert.equal(smokeCounts.get(`callsign_runtime-${version}-py3-none-any.whl`) ?? 0, 0, "Python wheel should not be fetched for Go fixture");

    assertNoJsRootPollution(project);
    assert.equal(existsSync(join(project, ".callsign/cli/callsign.js")), true, ".callsign/cli/callsign.js installed");
    assert.ok(readFileSync(join(project, "go.mod"), "utf8").includes(`${goModPath} v${version}`), "go.mod wired with Go runtime");

    const config = JSON.parse(readFileSync(join(project, "callsign.config.json"), "utf8"));
    assert.equal(config.namespace, "ORDERSGO");

    const goSource = readFileSync(join(project, "main.go"), "utf8");
    assert.match(goSource, /"github\.com\/EvanGribar\/Callsign\/runtimes\/go\/callsign"/, "setup added Go runtime import");
    assert.match(goSource, /callsign\.Identify\(errors\.New\("order missing"\), "ORDERSGO-/, "setup coded Go error site");

    const checkRun = run(process.execPath, [join(project, ".callsign/cli/callsign.js"), "check"], { cwd: project, shell: false });
    assert.equal(checkRun.status, 0, `callsign check failed after setup:\n${checkRun.stdout}\n${checkRun.stderr}`);
  });
});
