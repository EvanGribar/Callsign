#!/usr/bin/env node
// Prints the GitHub release notes for a tag: install instructions with the release's tarball
// URLs, then that version's section of CHANGELOG.md.
// Usage: node scripts/release-notes.mjs v0.1.0
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tag = process.argv[2];
if (!/^v\d+\.\d+\.\d+/.test(tag ?? "")) throw new Error("Usage: release-notes.mjs vX.Y.Z");
const version = tag.slice(1);
const repo = process.env.GITHUB_REPOSITORY ?? "EvanGribar/Callsign";
const base = `https://github.com/${repo}/releases/download/${tag}`;

const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
// Matches hand-written ("## [0.1.0] - 2026-12-08") and release-please ("## [0.2.0](url) (date)",
// "### [0.1.1](url) (date)") headings.
const start = changelog.search(new RegExp(`^###? \\[${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`, "m"));
if (start === -1) throw new Error(`CHANGELOG.md has no section for ${version}`);
const rest = changelog.slice(start);
const end = rest.slice(3).search(/^###? \[|^\[[^\]]+\]: /m);
const section = (end === -1 ? rest : rest.slice(0, end + 3)).split("\n").slice(1).join("\n").trim();

process.stdout.write(`## Install

### JavaScript / TypeScript (npm)

\`\`\`bash
npm install @callsign/runtime@${version}
npm install --save-dev @callsign/cli@${version}
npx @callsign/cli setup
\`\`\`

Works with \`pnpm\`, \`yarn\`, and \`bun\` (including \`bun.lockb\`). Verify npm OIDC build provenance with \`npm audit signatures\`. Always run the local CLI (\`npm exec callsign\` / \`npx @callsign/cli\`), never a bare \`npx callsign\`.

### Python (PyPI)

\`\`\`bash
pip install callsign-runtime==${version}
\`\`\`

### Verified GitHub Release tarballs (fallback)

Tarballs, the Python wheel, CycloneDX SBOMs (\`*.cdx.json\`), and \`SHA256SUMS\` are attached to this release:

\`\`\`bash
npm install ${base}/callsign-runtime-${version}.tgz
npm install --save-dev ${base}/callsign-cli-${version}.tgz
\`\`\`

Verify downloads against \`SHA256SUMS\`, or check the signed build provenance: \`gh attestation verify <file> --repo ${repo}\`. See [Install](https://github.com/${repo}/blob/${tag}/docs/install.md) and [Security](https://github.com/${repo}/blob/${tag}/docs/security.md).

Coding agents: install the Callsign plugin (Claude Code or Codex) or skill and ask it to set Callsign up.
See the [README](https://github.com/${repo}#readme).

${section}
`);
