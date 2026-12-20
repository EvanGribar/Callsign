import { describe, expect, it } from "vitest";
import { parse } from "@babel/parser";
import { forEachChild, someChild, walk, type Node } from "../src/ast.js";

function parseProgram(source: string): Node {
  return parse(source, { sourceType: "module", plugins: ["typescript"] }).program as unknown as Node;
}

describe("ast traversal helpers", () => {
  it("forEachChild visits single-node and array children while skipping metadata keys", () => {
    const program = parseProgram("/* lead */ const a = 1; const b = 2; /* trail */");
    const visited: string[] = [];
    forEachChild(program, (child) => {
      visited.push(child.type);
    });
    expect(visited).toEqual(["VariableDeclaration", "VariableDeclaration"]);
  });

  it("forEachChild does not short-circuit even if callback returns true", () => {
    const program = parseProgram("const a = 1; const b = 2; const c = 3;");
    const visited: string[] = [];
    forEachChild(program, ((child: Node) => {
      visited.push(child.type);
      return true;
    }) as (child: Node) => void);
    expect(visited).toHaveLength(3);
  });

  it("someChild short-circuits on the first matching child and returns false when none match", () => {
    const program = parseProgram("const a = 1; function f() {} const b = 2;");
    const visited: string[] = [];
    const found = someChild(program, (child) => {
      visited.push(child.type);
      return child.type === "FunctionDeclaration";
    });
    expect(found).toBe(true);
    expect(visited).toEqual(["VariableDeclaration", "FunctionDeclaration"]);

    const allVisited: string[] = [];
    const missing = someChild(program, (child) => {
      allVisited.push(child.type);
      return child.type === "ClassDeclaration";
    });
    expect(missing).toBe(false);
    expect(allVisited).toEqual(["VariableDeclaration", "FunctionDeclaration", "VariableDeclaration"]);
  });

  it("someChild short-circuits across single-node properties too", () => {
    const program = parseProgram("if (cond) { a(); } else { b(); }");
    const ifStmt = (program.body as Node[])[0]!;
    const visited: string[] = [];
    const found = someChild(ifStmt, (child) => {
      visited.push(child.type);
      return child.type === "Identifier";
    });
    expect(found).toBe(true);
    expect(visited).toEqual(["Identifier"]);
  });

  it("walk visits depth-first pre-order with accurate ancestor stacks", () => {
    const program = parseProgram("const x = foo();");
    const events: Array<{ type: string; ancestors: string[] }> = [];
    const ancestors: Node[] = [];
    walk(program, ancestors, (node, stack) => {
      events.push({ type: node.type, ancestors: stack.map((a) => a.type) });
    });
    expect(ancestors).toEqual([]);
    const callEvent = events.find((e) => e.type === "CallExpression");
    expect(callEvent?.ancestors).toEqual(["Program", "VariableDeclaration", "VariableDeclarator"]);
  });
});
