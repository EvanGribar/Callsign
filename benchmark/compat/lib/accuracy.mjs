/**
 * Transformation accuracy: undo Callsign's edits and compare with the original.
 *
 * `generate` only ever wraps an error expression as `identify(<expr>, "CODE")`
 * and adds one import of identify(). Removing both must give back the original
 * file byte for byte; any other difference means the rewrite changed code.
 */
import { parseFile, walk } from "./measure.mjs";

import { collectBindings, ScopeIndex } from "../../../packages/cli/dist/scope.js";

/** Remove identify(<expr>, "CODE") wrappers whose code is in `codes`, outermost first, until none are left. */
export function unwrap(file, text, codes) {
  for (let pass = 0; pass < 20; pass++) {
    const program = parseFile(file, text).program;
    const scope = new ScopeIndex(collectBindings(program, "@callsign/runtime"));
    const calls = [];
    walk(program, (node) => {
      if (
        node.type === "CallExpression" &&
        node.callee.type === "Identifier" &&
        scope.resolve(node.callee.name, node.start)?.runtimeIdentify &&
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
const IMPORT_LINE = /^(import \{ identify(?: as [\w$]+)? \} from "@callsign\/runtime(?:\/next)?";|const \{ identify(?:: [\w$]+)? \} = require\("@callsign\/runtime(?:\/next)?"\);)[ \t]*\r?\n?/m;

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
  // A new first import can include a second line break. Never discard source bytes.
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  // Babel can attach a leading semicolon on the following line to the last import.
  // In this case generate inserts a prefix only, directly before the next expression.
  const statement = m[0].slice(0, m[0].lastIndexOf(";") + 1);
  if (text.slice(0, m.index).endsWith(eol) &&
      text.slice(0, m.index - eol.length) + text.slice(m.index + statement.length) === before) return true;
  return without.startsWith(eol, m.index) && without.slice(0, m.index) + without.slice(m.index + eol.length) === before;
}
