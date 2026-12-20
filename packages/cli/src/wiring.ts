/**
 * Reading source for "is this adapter wired?" questions (`doctor`'s monitoring and framework checks).
 * Plain substring tests are fooled by a name in a comment or a string, and by importing something
 * else from the same module, so these look at code only.
 */

/**
 * Source with comments and the contents of strings and template literals blanked out (line breaks and
 * the quotes stay), so a helper's name in a comment or a message is not mistaken for a call. The text of
 * a module specifier (`from "x"`, `require("x")`, `import("x")`, `import "x"`) is kept for `importsModule`.
 */
export function codeOnly(source: string): string {
  let out = "";
  const n = source.length;
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  for (let i = 0; i < n; ) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < n && source[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      out += blank(source.slice(i, stop));
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      const isSpecifier =
        c !== "`" && /(?:\bfrom|\brequire\s*\(|\bimport\s*\(|\bimport)$/.test(out.replace(/\s+$/, ""));
      let j = i + 1;
      while (j < n && source[j] !== c && !(c !== "`" && source[j] === "\n")) j += source[j] === "\\" ? 2 : 1;
      const body = source.slice(i + 1, j);
      out += c + (isSpecifier ? body : blank(body)) + (source[j] === c ? c : "");
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `code` (from `codeOnly`) imports or requires exactly `module`. */
export function importsModule(code: string, module: string): boolean {
  return new RegExp(`(?:\\bfrom|\\brequire\\s*\\(|\\bimport\\s*\\(|\\bimport)\\s*["']${escapeRe(module)}["']`).test(
    code,
  );
}

/** Whether `name` appears in `code` (from `codeOnly`) as an identifier. */
export function usesName(code: string, name: string): boolean {
  return new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`).test(code);
}
