import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const blind = (text: string) => text.replace(/APP-[0-9A-F]{8}/g, "CODE");

async function generated(file: string, source: string) {
  fx = fixture({ [file]: source }, { namespace: "APP", include: [file] });
  expect((await fx.cli("generate")).code).toBe(0);
  expect((await fx.cli("check")).code).toBe(0);
  return blind(fx.read(file));
}

describe("Python errors held in a variable", () => {
  it("are coded where they are created, once however often they are raised", async () => {
    const out = await generated("a.py", `def f(x):\n    err = ValueError("v")\n    err.extra = x\n    if x:\n        raise err\n    raise err from x\n`);
    expect(out).toContain(`    err = identify(ValueError("v"), "CODE")\n`);
    expect(out.match(/identify\(/g)).toHaveLength(1);
  });

  it.each([
    ["a parameter", `def f(err):\n    err = ValueError("v")\n    raise err\n`],
    ["assigned twice", `def f():\n    err = ValueError("a")\n    err = ValueError("b")\n    raise err\n`],
    ["a loop variable", `def f(xs):\n    err = ValueError("a")\n    for err in xs:\n        raise err\n`],
    ["a keyword argument", `def f():\n    g(err=ValueError("a"),\n      n=1)\n    raise err\n`],
    ["from a helper", `def f():\n    err = make()\n    raise err\n`],
    ["assigned after the raise", `def f():\n    raise err\n    err = ValueError("a")\n`],
    ["unpacked", `def f():\n    a, err = 1, ValueError("a")\n    raise err\n`],
    ["unpacked after a subscript", `def f():\n    err = ValueError("a")\n    result["x"], err = run()\n    raise err\n`],
    ["unpacked in a nest", `def f():\n    err = ValueError("a")\n    a, (b, err) = run()\n    raise err\n`],
    ["unpacked after a condition", `def f(x):\n    err = ValueError("a")\n    if x: a, err = run()\n    raise err\n`],
    ["unpacked over two lines", `def f():\n    err = ValueError("a")\n    (a,\n     err) = run()\n    raise err\n`],
    ["redefined by def", `def f():\n    err = ValueError("a")\n    def err(): pass\n    raise err\n`],
    ["a module value", `err = ValueError("a")\ndef f():\n    raise err\n`],
    ["rebound globally", `err = ValueError("a")\ndef g():\n    global err\n    err = make()\nraise err\n`],
    ["a caught exception", `def f():\n    try:\n        g()\n    except KeyError as err:\n        raise err\n`],
  ])("are left alone when the name is %s", async (_name, source) => {
    expect(await generated("a.py", source)).toBe(source);
  });
});

describe("Go errors held in a variable", () => {
  const go = (body: string) => `package x\n\nimport (\n\t"errors"\n)\n\n${body}`;

  it("are coded where they are created, for := and var", async () => {
    const out = await generated("a.go", go(`func F(x int) error {\n\terr := errors.New("a")\n\tif x > 0 {\n\t\treturn err\n\t}\n\tvar other = errors.New("b")\n\tif x < 0 {\n\t\treturn other\n\t}\n\treturn err\n}\n`));
    expect(out).toContain(`err := callsign.Identify(errors.New("a"), "CODE")`);
    expect(out).toContain(`var other = callsign.Identify(errors.New("b"), "CODE")`);
    expect(out.match(/Identify\(/g)).toHaveLength(2);
  });

  it.each([
    ["shadowed by a closure parameter", `func F() {\n\terr := errors.New("a")\n\t_ = err\n\trun(func(err error) error {\n\t\treturn err\n\t})\n}\n`],
    ["a named result", `func F() (err error) {\n\terr = errors.New("a")\n\treturn err\n}\n`],
    ["assigned twice", `func F() error {\n\terr := errors.New("a")\n\terr = errors.New("b")\n\treturn err\n}\n`],
    ["reassigned beside a map entry", `func F() error {\n\terr := errors.New("a")\n\terr, m["k"] = two()\n\treturn err\n}\n`],
    ["reassigned beside a pointer", `func F() error {\n\terr := errors.New("a")\n\terr, *p = two()\n\treturn err\n}\n`],
    ["passed by address", `func F() error {\n\terr := errors.New("a")\n\terrors.As(nil, &err)\n\treturn err\n}\n`],
    ["declared in another block", `var e = errors.New("p")\n\nfunc F(x int) error {\n\tif x > 0 {\n\t\te := errors.New("a")\n\t\t_ = e\n\t}\n\treturn e\n}\n`],
    ["declared in another case", `var e = errors.New("p")\n\nfunc F(x int) error {\n\tswitch x {\n\tcase 1:\n\t\te := errors.New("a")\n\t\t_ = e\n\tcase 2:\n\t\treturn e\n\t}\n\treturn nil\n}\n`],
  ])("are left alone when the variable is %s", async (_name, body) => {
    expect(await generated("a.go", go(body))).toBe(go(body));
  });
});
