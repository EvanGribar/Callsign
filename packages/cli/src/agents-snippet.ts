// The block `setup` adds to AGENTS.md or CLAUDE.md. It is a copy of the snippet in
// docs/agents.md and skills/callsign-setup/references/manual-setup.md; scripts/check-agent-docs.mjs fails CI if
// the three differ. It is here so the advice is complete for someone who has only the installed
// package, not a checkout of the repository.
const AGENTS_SNIPPET = `## Error codes (Callsign)

This project gives every error a permanent code like \`APP-8F29C2A1\`, using Callsign. The codes
let anyone go from a bug report or log line straight to the code that failed, so keep them correct.

- **Given an error code?** Run \`npx --no -- callsign context <code> --json\` first (or
  \`npx --no -- callsign inspect <code> --json\` on CLI 0.5.0 or older) and start from the file and
  line it reports. To match the error against a log line or report, use \`message\`; when \`message\`
  is \`null\` (the text is built at run time), use \`messagePattern\` instead, for example
  \`Order \${…} not found\`, where each \`\${…}\` varies. A null \`message\` does not mean the error has
  no message, and \`messagePattern\` is read from the source, never from the registry.
- **Adding an error?** Raise or throw a plain error in the project's language (or a custom error
  class). Never copy, edit or invent a Callsign error code or wrapper call: Callsign assigns codes.
- **Moving, renaming or rewording code?** Fine. Keep the existing Callsign wrapper or annotation;
  the code moves with it.
- **Before finishing a task that changed source code:** run \`npx --no -- callsign check --json --compact\`.
  If it fails, run \`npx --no -- callsign generate --json\`, then check again, and commit
  \`.callsign/errors.json\` with the source changes.
- Codes printed by \`generate --dry-run\` are provisional previews: a real run mints different ones.
  Only quote or document codes from the real \`generate\` or from \`check\`/\`inspect\`.
- Use the project's own CLI (\`npx --no -- callsign\`), never a bare \`npx callsign\`.`;

export function renderAgentsSnippet(runner: string, namespace = "APP"): string {
  return AGENTS_SNIPPET.replaceAll("npx --no -- callsign", runner).replaceAll("APP-8F29C2A1", `${namespace}-8F29C2A1`);
}
