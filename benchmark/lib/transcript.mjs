// Parses Claude Code `--output-format stream-json --verbose` transcripts into metrics.
// Only fields that are present are reported; nothing is estimated.

export function parseStreamJson(text) {
  const events = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial or non-JSON lines.
    }
  }
  return events;
}

function toolUses(events) {
  const seen = new Map();
  for (const event of events) {
    if (event.type !== "assistant" || !Array.isArray(event.message?.content)) continue;
    // Calls made inside subagents carry parent_tool_use_id; count them too, but mark them.
    for (const block of event.message.content) {
      if (block?.type === "tool_use" && !seen.has(block.id)) {
        seen.set(block.id, { name: block.name, input: block.input ?? {}, nested: Boolean(event.parent_tool_use_id) });
      }
    }
  }
  return [...seen.values()];
}

const RESOLVE_CLI = /(^|[\s;&|(`])(npx\s+|pnpm\s+(exec\s+)?|npm\s+exec\s+|yarn\s+|\.\/node_modules\/\.bin\/)?resolve\s+(inspect|list|scan|check|generate|init|manifest)\b/;

function touchesFile(call, file) {
  const base = file.split("/").pop();
  const input = call.input;
  if (call.name === "Read" || call.name === "Edit" || call.name === "Write" || call.name === "MultiEdit" || call.name === "NotebookEdit") {
    const p = String(input.file_path ?? input.path ?? "");
    return p === file || p.endsWith("/" + file) || p.endsWith("\\" + file.replace(/\//g, "\\"));
  }
  if (call.name === "Bash") {
    const cmd = String(input.command ?? "");
    return /\b(cat|sed|head|tail|less|nl|awk|bat|view|vi|vim|nano)\b/.test(cmd) && cmd.includes(base);
  }
  return false;
}

/**
 * @param {object[]} events stream-json events
 * @param {{ targetFile: string, forbiddenPaths: string[] }} opts
 */
export function transcriptMetrics(events, { targetFile, forbiddenPaths = [] }) {
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const result = [...events].reverse().find((e) => e.type === "result");
  const calls = toolUses(events);
  const byName = {};
  for (const c of calls) byName[c.name] = (byName[c.name] ?? 0) + 1;

  const firstTargetIndex = calls.findIndex((c) => touchesFile(c, targetFile));
  const resolveCliCalls = calls.filter((c) => c.name === "Bash" && RESOLVE_CLI.test(String(c.input.command ?? ""))).length;
  const skillCalls = calls.filter((c) => c.name === "Skill" && JSON.stringify(c.input).toLowerCase().includes("resolve")).length;
  const skillFileReads = calls.filter((c) => c.name === "Read" && String(c.input.file_path ?? "").includes(".claude/skills/resolve")).length;
  const contamination = forbiddenPaths.filter((p) => p && calls.some((c) => JSON.stringify(c.input).includes(p)));

  const usage = result?.usage ?? {};
  const tokens =
    result?.usage === undefined
      ? undefined
      : {
          input: usage.input_tokens ?? 0,
          output: usage.output_tokens ?? 0,
          cacheCreation: usage.cache_creation_input_tokens ?? 0,
          cacheRead: usage.cache_read_input_tokens ?? 0,
        };
  if (tokens) tokens.total = tokens.input + tokens.output + tokens.cacheCreation + tokens.cacheRead;

  const skills = init?.skills ?? init?.slash_commands;
  const resolveSkillAvailable = Array.isArray(skills)
    ? skills.some((s) => /(^|[:/])resolve$/.test(typeof s === "string" ? s : String(s?.name ?? "")))
    : undefined;

  const rateLimitEvents = events
    .filter((e) => /rate.?limit/i.test(String(e.type ?? "")) || /rate.?limit/i.test(String(e.subtype ?? "")))
    .map((e) => JSON.stringify(e).slice(0, 1000));

  return {
    model: init?.model,
    claudeCodeVersion: init?.claude_code_version,
    availableTools: init?.tools,
    availableSkills: skills,
    resolveSkillAvailable,
    mcpServers: init?.mcp_servers,
    resultSubtype: result?.subtype,
    resultText: result?.is_error ? String(result?.result ?? "").slice(0, 500) : undefined,
    apiErrorStatus: result?.api_error_status ?? undefined,
    terminalReason: result?.terminal_reason ?? undefined,
    rateLimitEvents,
    isError: result?.is_error ?? (result === undefined ? true : false),
    numTurns: result?.num_turns,
    apiDurationMs: result?.duration_api_ms,
    agentDurationMs: result?.duration_ms,
    costUsd: result?.total_cost_usd,
    tokens,
    toolCalls: calls.length,
    nestedToolCalls: calls.filter((c) => c.nested).length,
    toolCallsByName: byName,
    toolCallsBeforeTargetOpened: firstTargetIndex === -1 ? null : firstTargetIndex,
    resolveCliCalls,
    resolveSkillUsed: skillCalls + skillFileReads > 0,
    contamination,
  };
}
