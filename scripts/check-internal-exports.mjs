#!/usr/bin/env node
// Static check ensuring internal modules in packages/cli and packages/runtime
// do not export runtime values with zero external importers.
//
// Excludes public package entrypoints declared in each package's package.json
// (`exports` and `bin`). Counts static value imports, value re-exports, and
// dynamic `import(...)` references across package source and test files.
//
// Usage: node scripts/check-internal-exports.mjs [--root <dir>]   (exit 1 on a problem)
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../packages/cli/package.json", import.meta.url));
const { parse } = require("@babel/parser");

const PACKAGES = ["packages/cli", "packages/runtime"];
const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const CONSUMER_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
// Dead zero-reference functions tracked for removal in a separate issue; do not expand this list.
const KNOWN_DEAD_EXPORTS = new Set([
  "packages/cli/src/errors.ts:constInitializers",
  "packages/cli/src/languages/native/common.ts:afterLine",
  "packages/cli/src/languages/text.ts:nextLineStart",
]);

function toPosix(p) {
  return p.replace(/\\/g, "/");
}

function walkFiles(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      walkFiles(full, exts, out);
    } else if (st.isFile() && !entry.endsWith(".d.ts") && exts.has(extname(entry))) {
      out.push(resolve(full));
    }
  }
  return out;
}

function collectStrings(value, out = []) {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

function mapDistToSrc(pkgDir, target) {
  const cleaned = target.replace(/^\.\//, "");
  const m = /^(?:dist\/(?:esm|cjs)\/|dist\/)(.+?)(?:\.d\.ts|\.[cm]?js)$/.exec(cleaned);
  if (!m) return null;
  const stem = m[1];
  for (const ext of [".ts", ".tsx", ".mts", ".cts"]) {
    const candidate = resolve(pkgDir, "src", `${stem}${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function discoverPublicEntrypoints(pkgDir) {
  const pkgPath = join(pkgDir, "package.json");
  const entrypoints = new Set();
  if (!existsSync(pkgPath)) return entrypoints;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const targets = [...collectStrings(pkg.exports), ...collectStrings(pkg.bin)];
  for (const target of targets) {
    const srcFile = mapDistToSrc(pkgDir, target);
    if (srcFile) entrypoints.add(srcFile);
  }
  return entrypoints;
}

function resolveRelativeImport(fromFile, specifier) {
  if (!specifier?.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [];
  if (/\.[cm]?js$/.test(base)) {
    const stem = base.replace(/\.[cm]?js$/, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, base);
  } else {
    candidates.push(base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`);
  }
  candidates.push(join(base, "index.ts"), join(base, "index.tsx"), join(base, "index.mts"));
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return resolve(c);
  }
  return null;
}

function parseFile(filePath) {
  const code = readFileSync(filePath, "utf8");
  const ext = extname(filePath);
  const plugins = [];
  if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") plugins.push("typescript");
  if (ext === ".tsx" || ext === ".jsx") plugins.push("jsx");
  return parse(code, { sourceType: "unambiguous", plugins, errorRecovery: true });
}

function collectPatternNames(node, out = []) {
  if (!node) return out;
  switch (node.type) {
    case "Identifier":
      out.push({ name: node.name, line: node.loc?.start.line ?? 1 });
      break;
    case "ObjectPattern":
      for (const prop of node.properties) {
        if (prop.type === "RestElement") collectPatternNames(prop.argument, out);
        else collectPatternNames(prop.value, out);
      }
      break;
    case "ArrayPattern":
      for (const el of node.elements) collectPatternNames(el, out);
      break;
    case "AssignmentPattern":
      collectPatternNames(node.left, out);
      break;
    case "RestElement":
      collectPatternNames(node.argument, out);
      break;
  }
  return out;
}

function nameOf(node) {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "StringLiteral") return node.value;
  return null;
}

function staticString(node) {
  if (!node) return null;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  return null;
}

function extractValueExports(ast) {
  const localValues = new Set();
  const localTypes = new Set();
  for (const stmt of ast.program.body) {
    if (stmt.type === "FunctionDeclaration" && !stmt.declare && stmt.id) localValues.add(stmt.id.name);
    else if (stmt.type === "ClassDeclaration" && !stmt.declare && stmt.id) localValues.add(stmt.id.name);
    else if (stmt.type === "TSEnumDeclaration" && !stmt.declare && stmt.id) localValues.add(stmt.id.name);
    else if (stmt.type === "VariableDeclaration" && !stmt.declare) {
      for (const decl of stmt.declarations) {
        for (const b of collectPatternNames(decl.id)) localValues.add(b.name);
      }
    } else if (stmt.type === "ImportDeclaration" && stmt.importKind !== "type") {
      for (const spec of stmt.specifiers) {
        if (spec.importKind === "type") continue;
        if (spec.local?.name) localValues.add(spec.local.name);
      }
    } else if (stmt.type === "TSTypeAliasDeclaration" || stmt.type === "TSInterfaceDeclaration") {
      if (stmt.id?.name) localTypes.add(stmt.id.name);
    }
  }

  const exports = [];
  for (const stmt of ast.program.body) {
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.exportKind === "type") continue;
      if (stmt.declaration) {
        const d = stmt.declaration;
        if (d.declare) continue;
        if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration" || d.type === "TSEnumDeclaration") {
          if (d.id?.name) exports.push({ name: d.id.name, line: d.id.loc?.start.line ?? stmt.loc?.start.line ?? 1 });
        } else if (d.type === "VariableDeclaration") {
          for (const decl of d.declarations) {
            for (const b of collectPatternNames(decl.id)) exports.push(b);
          }
        }
      } else if (stmt.source) {
        for (const spec of stmt.specifiers) {
          if (spec.exportKind === "type") continue;
          const exported = nameOf(spec.exported);
          if (exported) exports.push({ name: exported, line: spec.loc?.start.line ?? stmt.loc?.start.line ?? 1 });
        }
      } else {
        for (const spec of stmt.specifiers) {
          if (spec.exportKind === "type") continue;
          const local = nameOf(spec.local);
          const exported = nameOf(spec.exported);
          if (!exported) continue;
          if (local && localTypes.has(local) && !localValues.has(local)) continue;
          exports.push({ name: exported, line: spec.loc?.start.line ?? stmt.loc?.start.line ?? 1 });
        }
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      if (stmt.exportKind === "type") continue;
      exports.push({ name: "default", line: stmt.loc?.start.line ?? 1 });
    }
  }
  return exports;
}

function addRef(refs, targetFile, name) {
  if (!targetFile) return;
  let set = refs.get(targetFile);
  if (!set) {
    set = new Set();
    refs.set(targetFile, set);
  }
  set.add(name);
}

function extractDynamicImportNames(ancestors) {
  // Walk upward through AwaitExpression / ParenthesizedExpression / TSAsExpression
  let idx = ancestors.length - 1;
  let cur = ancestors[idx];
  while (idx > 0) {
    const parent = ancestors[idx - 1];
    if (
      parent.type === "AwaitExpression" ||
      parent.type === "ParenthesizedExpression" ||
      parent.type === "TSAsExpression"
    ) {
      cur = parent;
      idx--;
      continue;
    }
    if (parent.type === "VariableDeclarator" && parent.init === cur && parent.id?.type === "ObjectPattern") {
      const names = [];
      for (const prop of parent.id.properties) {
        if (prop.type !== "ObjectProperty" || prop.computed) return ["*"];
        const key = nameOf(prop.key);
        if (!key) return ["*"];
        names.push(key);
      }
      return names;
    }
    if (
      parent.type === "MemberExpression" &&
      parent.object === cur &&
      !parent.computed &&
      parent.property?.type === "Identifier"
    ) {
      const prop = parent.property.name;
      if (prop !== "then" && prop !== "catch" && prop !== "finally") return [prop];
    }
    break;
  }
  return ["*"];
}

function walkAst(node, ancestors, visitor) {
  if (!node || typeof node !== "object") return;
  visitor(node, ancestors);
  ancestors.push(node);
  for (const [key, val] of Object.entries(node)) {
    if (
      key === "loc" ||
      key === "start" ||
      key === "end" ||
      key === "extra" ||
      key === "leadingComments" ||
      key === "trailingComments" ||
      key === "innerComments"
    ) {
      continue;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && typeof item.type === "string") {
          walkAst(item, ancestors, visitor);
        }
      }
    } else if (val && typeof val === "object" && typeof val.type === "string") {
      walkAst(val, ancestors, visitor);
    }
  }
  ancestors.pop();
}

function collectReferences(filePath, ast, refs) {
  for (const stmt of ast.program.body) {
    if (stmt.type === "ImportDeclaration") {
      if (stmt.importKind === "type") continue;
      const target = resolveRelativeImport(filePath, stmt.source?.value);
      if (!target) continue;
      for (const spec of stmt.specifiers) {
        if (spec.importKind === "type") continue;
        if (spec.type === "ImportSpecifier") {
          const imported = nameOf(spec.imported);
          if (imported) addRef(refs, target, imported);
        } else if (spec.type === "ImportDefaultSpecifier") {
          addRef(refs, target, "default");
        } else if (spec.type === "ImportNamespaceSpecifier") {
          addRef(refs, target, "*");
        }
      }
    } else if (stmt.type === "ExportNamedDeclaration" && stmt.source) {
      if (stmt.exportKind === "type") continue;
      const target = resolveRelativeImport(filePath, stmt.source.value);
      if (!target) continue;
      for (const spec of stmt.specifiers) {
        if (spec.exportKind === "type") continue;
        if (spec.type === "ExportSpecifier") {
          const local = nameOf(spec.local);
          if (local) addRef(refs, target, local);
        } else if (spec.type === "ExportNamespaceSpecifier") {
          addRef(refs, target, "*");
        } else if (spec.type === "ExportDefaultSpecifier") {
          addRef(refs, target, "default");
        }
      }
    } else if (stmt.type === "ExportAllDeclaration") {
      if (stmt.exportKind === "type") continue;
      const target = resolveRelativeImport(filePath, stmt.source?.value);
      if (target) addRef(refs, target, "*");
    }
  }

  walkAst(ast.program, [], (node, ancestors) => {
    let sourceNode = null;
    if (node.type === "ImportExpression") sourceNode = node.source;
    else if (node.type === "CallExpression" && node.callee?.type === "Import") sourceNode = node.arguments?.[0];
    if (!sourceNode) return;
    const spec = staticString(sourceNode);
    const target = resolveRelativeImport(filePath, spec);
    if (!target) return;
    for (const name of extractDynamicImportNames([...ancestors, node])) {
      addRef(refs, target, name);
    }
  });
}

/**
 * Checks all internal modules in packages/cli and packages/runtime under `rootDir`.
 * Returns `{ checkedFiles, problems }` where each problem has `{ file, line, name, message }`.
 */
export function checkInternalExports(rootDir) {
  const absRoot = resolve(rootDir);
  const publicEntrypoints = new Set();
  const srcFiles = [];
  const consumerFiles = new Set();

  for (const relPkg of PACKAGES) {
    const pkgDir = join(absRoot, relPkg);
    if (!existsSync(pkgDir)) continue;
    for (const ep of discoverPublicEntrypoints(pkgDir)) publicEntrypoints.add(ep);
    for (const f of walkFiles(join(pkgDir, "src"), SOURCE_EXTS)) {
      srcFiles.push(f);
      consumerFiles.add(f);
    }
    for (const f of walkFiles(join(pkgDir, "test"), CONSUMER_EXTS)) {
      consumerFiles.add(f);
    }
  }

  const parsedCache = new Map();
  const refs = new Map();

  for (const file of consumerFiles) {
    const ast = parseFile(file);
    parsedCache.set(file, ast);
    collectReferences(file, ast, refs);
  }

  const problems = [];
  let checkedFiles = 0;

  for (const file of srcFiles.sort()) {
    if (publicEntrypoints.has(file)) continue;
    checkedFiles++;
    const ast = parsedCache.get(file);
    const exports = extractValueExports(ast);
    const importedNames = refs.get(file);
    for (const exp of exports) {
      if (importedNames?.has("*") || importedNames?.has(exp.name)) continue;
      const relFile = toPosix(relative(absRoot, file));
      if (KNOWN_DEAD_EXPORTS.has(`${relFile}:${exp.name}`)) continue;
      problems.push({
        file: relFile,
        line: exp.line,
        name: exp.name,
        message: `${relFile}:${exp.line}: unimported internal value export "${exp.name}"`,
      });
    }
  }

  return { checkedFiles, problems };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argRoot = process.argv.indexOf("--root");
  const root =
    argRoot > 0 ? resolve(process.argv[argRoot + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { checkedFiles, problems } = checkInternalExports(root);
  if (problems.length > 0) {
    console.error(
      `check-internal-exports: ${problems.length} problem(s)\n${problems.map((p) => `  ${p.message}`).join("\n")}`,
    );
    process.exit(1);
  }
  console.log(`check-internal-exports: ${checkedFiles} internal modules ok`);
}
