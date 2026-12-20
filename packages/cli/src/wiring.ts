/**
 * Reading source for "is this adapter wired?" questions (`doctor`'s monitoring and framework checks).
 * Plain substring tests are fooled by a name in a comment or a string, and by importing something
 * else from the same module, so these look at code only.
 */

function isWordCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95;
}

function isSpaceCode(code: number, ch: string): boolean {
  if (code <= 32) return code === 32 || (code >= 9 && code <= 13);
  return code >= 128 && /\s/.test(ch);
}

/**
 * Source with comments and the contents of strings and template literals blanked out (line breaks and
 * the quotes stay), so a helper's name in a comment or a message is not mistaken for a call. The text of
 * a module specifier (`from "x"`, `require("x")`, `import("x")`, `import "x"`) is kept for `importsModule`.
 */
export function codeOnly(source: string): string {
  const out: string[] = [];
  const n = source.length;
  const blank = (s: string) => (s.includes("\n") ? s.replace(/[^\n]/g, " ") : " ".repeat(s.length));
  let prev2 = "";
  let prev1 = "";
  for (let i = 0; i < n; ) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < n && source[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      out.push(blank(source.slice(i, stop)));
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      const isSpecifier =
        c !== "`" &&
        (prev1 === "from" || prev1 === "import" || (prev1 === "(" && (prev2 === "require" || prev2 === "import")));
      let j = i + 1;
      while (j < n && source[j] !== c && !(c !== "`" && source[j] === "\n")) j += source[j] === "\\" ? 2 : 1;
      const body = source.slice(i + 1, j);
      out.push(c, isSpecifier ? body : blank(body), source[j] === c ? c : "");
      prev2 = prev1;
      prev1 = c;
      i = j + 1;
    } else {
      const code = source.charCodeAt(i);
      if (isWordCode(code)) {
        let j = i + 1;
        while (j < n && isWordCode(source.charCodeAt(j))) j++;
        const word = source.slice(i, j);
        out.push(word);
        prev2 = prev1;
        prev1 = word;
        i = j;
      } else if (isSpaceCode(code, c)) {
        let j = i + 1;
        while (j < n && isSpaceCode(source.charCodeAt(j), source[j]!)) j++;
        out.push(source.slice(i, j));
        i = j;
      } else {
        out.push(c);
        prev2 = prev1;
        prev1 = c;
        i++;
      }
    }
  }
  return out.join("");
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
