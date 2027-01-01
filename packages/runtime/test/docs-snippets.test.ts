import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Guides must not name runtime exports that do not exist.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const docs = ["docs/runtime.md", "docs/rfc9457.md"];

function valueImports(markdown: string): { specifier: string; name: string }[] {
  const found: { specifier: string; name: string }[] = [];
  for (const [, code] of markdown.matchAll(/```(?:ts|tsx|js)\r?\n([\s\S]*?)```/g)) {
    for (const [, names, specifier] of code!.matchAll(/import\s*\{([^}]*)\}\s*from\s*"(@callsign-dev\/runtime[^"]*)"/g)) {
      for (const raw of names!.split(",")) {
        const name = raw.trim().split(/\s+as\s+/)[0]!;
        if (name && !name.startsWith("type ")) found.push({ specifier: specifier!, name });
      }
    }
  }
  return found;
}

describe("runtime guide snippets", () => {
  for (const doc of docs) {
    it(`${doc} imports only real exports`, async () => {
      const imports = valueImports(readFileSync(root + doc, "utf8"));
      expect(imports.length).toBeGreaterThan(0);
      for (const { specifier, name } of imports) {
        const entry = specifier.replace("@callsign-dev/runtime", "").replace(/^\//, "") || "index";
        const exports = (await import(`../src/${entry === "next/client" ? "next-client" : entry}.ts`)) as object;
        expect(Object.keys(exports), `${specifier} has no export ${name}`).toContain(name);
      }
    });
  }
});
