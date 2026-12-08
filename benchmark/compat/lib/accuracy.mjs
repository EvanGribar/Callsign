/**
 * Transformation accuracy: undo Callsign's edits and compare with the original.
 *
 * `generate` only ever wraps an error expression as `identify(<expr>, "CODE")`
 * and adds one import of identify(). Removing both must give back the original
 * file byte for byte; any other difference means the rewrite changed code.
 */
import { parseFile, walk } from "./measure.mjs";

const RUNTIME = "@callsign/runtime";

/** The local name identify() has in this file, from its import or require. */
function identifyLocal(program) {
  let local = null;
  walk(program, (node) => {
    if (local) return;
    if (node.type === "ImportDeclaration" && node.source.value === RUNTIME) {
      for (const s of node.specifiers) if (s.type === "ImportSpecifier" && (s.imported.name ?? s.imported.value) === "identify") local = s.local.name;
    }
    if (
      node.type === "VariableDeclarator" &&
      node.init?.type === "CallExpression" &&
      node.init.callee.name === "require" &&
      node.init.arguments[0]?.value === RUNTIME &&
      node.id.type === "ObjectPattern"
    ) {
      for (const p of node.id.properties) if (p.key?.name === "identify" && p.value?.type === "Identifier") local = p.value.name;
    }
  });
  return local;
}

/** Remove identify(<expr>, "CODE") wrappers whose code is in `codes`, outermost first, until none are left. */
export function unwrap(file, text, codes) {
  for (let pass = 0; pass < 20; pass++) {
    const program = parseFile(file, text).program;
    const local = identifyLocal(program);
    if (!local) return text;
    const calls = [];
    walk(program, (node) => {
      if (
        node.type === "CallExpression" &&
        node.callee.type === "Identifier" &&
        node.callee.name === local &&
        node.arguments.length === 2 &&
        node.arguments[1].type === "StringLiteral" &&
        codes.has(node.arguments[1].value)
      ) {
        calls.push(node);
      }
    });
    if (calls.length === 0) return text;
    const outer = calls.filter((c) => !calls.some((o) => o !== c && o.start <= c.start && o.end >= c.end));
    for (const c of outer.sort((a, b) => b.start - a.start)) {
      const inner = c.arguments[0];
      text = text.slice(0, c.start) + text.slice(inner.start, inner.end) + text.slice(c.end);
    }
  }
  return text;
}

/** The import/require statements generate can add, for any local name. */
const IMPORT_LINE = /^(import \{ identify(?: as [\w$]+)? \} from "@callsign\/runtime";|const \{ identify(?:: [\w$]+)? \} = require\("@callsign\/runtime"\);)[ \t]*\r?\n?/m;

/**
 * Whether `after` is `before` with only Callsign's edits: identify() wrappers
 * with the given codes and one added import line.
 */
export function isLossless(file, before, after, codes) {
  let text = unwrap(file, after, codes);
  if (text === before) return true;
  const m = IMPORT_LINE.exec(text);
  if (!m) return false;
  const without = text.slice(0, m.index) + text.slice(m.index + m[0].length);
  if (without === before) return true;
  // The import may have been given its own blank line before or after.
  return [without.slice(0, m.index - 1) + without.slice(m.index), without.slice(0, m.index) + without.slice(m.index + 1)].includes(before);
}
