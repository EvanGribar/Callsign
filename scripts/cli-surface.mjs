#!/usr/bin/env node
// Reads the command-line surface (commands and their options) of a built Callsign CLI by parsing
// its own `--help` output, so it works on any release, including ones built from older sources.
//
// Usage: node scripts/cli-surface.mjs <path-to-bin.js>   prints JSON {version, commands:{name:[flags]}}
import { execFile, execFileSync } from "node:child_process";

const flags = (text) => [...new Set([...text.matchAll(/^\s+(?:-\w, )?(--[a-z][a-z-]*)/gm)].map((m) => m[1]))].filter((f) => f !== "--help" && f !== "--version").sort();
const section = (text, header) => text.split(new RegExp(`^${header}:\\n`, "m"))[1]?.split(/\n\n/)[0] ?? "";

function commandsFromHelp(top) {
  const commands = {};
  for (const block of top.split(/\n\n+/)) {
    const header = /^([^\n:]+):?\n/.exec(block)?.[1];
    if (!header || /^(?:Usage|Arguments|Options|Global Options|Examples|Exit codes)$/.test(header)) continue;
    for (const m of block.matchAll(/^ {2}([a-z][a-z-]*)\b/gm)) if (m[1] !== "help") commands[m[1]] = [];
  }
  return commands;
}

/** @returns {{version: string, global: string[], commands: Record<string, string[]>}} */
export function readSurface(bin) {
  const run = (...args) => execFileSync(process.execPath, [bin, ...args], { encoding: "utf8" });
  const top = run("--help");
  const commands = commandsFromHelp(top);
  for (const name of Object.keys(commands)) commands[name] = flags(section(run("help", name), "Options"));
  return {
    version: run("--version").trim(),
    global: flags(section(top, "Options")),
    commands: Object.fromEntries(Object.entries(commands).sort(([a], [b]) => a.localeCompare(b))),
  };
}

function runAsync(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [bin, ...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve(stdout);
    });
  });
}

/** Async variant of readSurface that runs the per-command help queries concurrently. */
export async function readSurfaceAsync(bin, concurrency = 8) {
  const [top, version] = await Promise.all([runAsync(bin, ["--help"]), runAsync(bin, ["--version"])]);
  const commands = commandsFromHelp(top);
  const names = Object.keys(commands);
  const results = new Array(names.length);
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const i = next++;
      results[i] = flags(section(await runAsync(bin, ["help", names[i]]), "Options"));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, worker));
  for (let i = 0; i < names.length; i++) commands[names[i]] = results[i];
  return {
    version: version.trim(),
    global: flags(section(top, "Options")),
    commands: Object.fromEntries(Object.entries(commands).sort(([a], [b]) => a.localeCompare(b))),
  };
}

if (process.argv[1] === import.meta.filename) {
  if (!process.argv[2]) throw new Error("usage: cli-surface.mjs <path-to-bin.js>");
  console.log(JSON.stringify(readSurface(process.argv[2]), null, 2));
}
