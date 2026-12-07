// Agent adapters. Each takes a prepared workspace and a prompt, works in the workspace, and
// returns { transcriptText, exitCode, timedOut }.
//
//   claude-code  Claude Code in headless mode, one fresh process and session per run.
//   oracle       Applies the reference fix and writes the correct answer. Tests the pipeline only.
//   noop         Does nothing. Tests that grading gives no credit for no work.

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatches } from "./workspace.mjs";
import { ANSWER_FILE } from "./prompt.mjs";

export const AGENTS = {
  "claude-code": runClaudeCode,
  oracle: runOracle,
  noop: async () => ({ transcriptText: "", exitCode: 0, timedOut: false }),
};

/** Same tools for every group. Web access and subagents are off so every step is measured. */
export const CLAUDE_TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "Skill", "TodoWrite"];
export const CLAUDE_DISALLOWED = ["WebFetch", "WebSearch", "Agent", "Task"];

export function claudeArgs({ prompt, model, effort, extraArgs = [] }) {
  const args = [
    "-p",
    prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--setting-sources",
    "project",
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({ mcpServers: {} }),
    "--allowedTools",
    CLAUDE_TOOLS.join(","),
    "--disallowedTools",
    CLAUDE_DISALLOWED.join(","),
  ];
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  return [...args, ...extraArgs];
}

async function runClaudeCode({ ws, prompt, options }) {
  const env = { ...process.env };
  // Don't let a parent Claude Code session leak into the child.
  for (const key of Object.keys(env)) {
    if (key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_")) delete env[key];
  }
  if (options.isolateConfig) {
    // A fresh, empty config dir: no user CLAUDE.md, skills, plugins, memory or MCP servers.
    // Needs ANTHROPIC_API_KEY (or another non-keychain credential) in the environment.
    env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "resolve-bench-claude-config-"));
  }
  const args = claudeArgs({ prompt, model: options.model, effort: options.effort, extraArgs: options.claudeArgs });
  return new Promise((resolve) => {
    const child = spawn(options.claudeBin ?? "claude", args, { cwd: ws, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, options.timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ transcriptText: out, stderr: err + String(e), exitCode: -1, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ transcriptText: out, stderr: err, exitCode: code, timedOut });
    });
  });
}

async function runOracle({ ws, task, info }) {
  applyPatches(ws, task.patches, { reverse: true });
  writeFileSync(
    join(ws, ANSWER_FILE),
    JSON.stringify({ file: info.location.file, line: info.throwLine, function: info.location.symbol, rootCause: "reference fix" }) + "\n",
  );
  return { transcriptText: "", exitCode: 0, timedOut: false };
}
