#!/usr/bin/env node
/**
 * Cross-language runtime conformance runner.
 *
 * Verifies the shared vectors in spec/conformance/runtime-contract.json across JavaScript and all
 * six native runtimes (Python, Go, JVM, .NET, PHP, Ruby):
 *   - empty error codes ignored in identify(), getErrorCode(), isIdentified(), attributes(), problemDetails()
 *   - first-code-wins semantics
 *   - cause chains, multi-error containers, max depth, and cyclic single/multi-error graphs
 *   - incident ID format (20-char Crockford base32)
 *   - RFC 9457 problem details shape, status fallback, code omission, and no message leakage
 *   - error attributes ("callsign.code") emission and omission
 *
 * Uses zero third-party test dependencies for JVM (javac/java) and .NET (System.Text.Json).
 *
 *   node scripts/runtime-conformance.mjs                 # every runtime whose toolchain is installed
 *   node scripts/runtime-conformance.mjs js go python    # only these
 *   node scripts/runtime-conformance.mjs --require-all   # fail instead of skipping a missing toolchain (CI)
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repo = resolve(import.meta.dirname, "..");
const runtimesDir = join(repo, "runtimes");
const contractPath = join(repo, "spec/conformance/runtime-contract.json");
const exe = process.platform === "win32" ? ".exe" : "";

const args = process.argv.slice(2);
const requireAll = args.includes("--require-all");
const only = args.filter((a) => !a.startsWith("--"));

function which(name, envVar) {
  if (envVar && process.env[envVar]) return process.env[envVar];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    for (const ext of process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]) {
      const p = join(dir, name + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

function javaTool(name) {
  if (process.env.JAVA_HOME) {
    const p = join(process.env.JAVA_HOME, "bin", name + exe);
    if (existsSync(p)) return p;
  }
  return which(name);
}

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, {
    encoding: "utf8",
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd),
    ...opts,
  });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${argv.join(" ")} failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout;
}

function javaSources(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile() && e.name.endsWith(".java")) out.push(join(e.parentPath ?? e.path, e.name));
  }
  return out;
}

function detectDotnetTfm(dotnet) {
  const version = run(dotnet, ["--version"]).trim();
  const major = Number.parseInt(version.split(".")[0] ?? "8", 10);
  return Number.isFinite(major) && major >= 8 ? `net${major}.0` : "net8.0";
}

// ---------------------------------------------------------------------------
// JavaScript harness (runs directly in-process against built packages/runtime)
// ---------------------------------------------------------------------------
async function runJs() {
  const distBase = join(repo, "packages/runtime/dist/esm");
  if (!existsSync(join(distBase, "index.js"))) {
    throw new Error("packages/runtime is not built; run `pnpm build` first");
  }
  const core = await import(pathToFileURL(join(distBase, "index.js")).href);
  const http = await import(pathToFileURL(join(distBase, "http.js")).href);
  const obs = await import(pathToFileURL(join(distBase, "observability.js")).href);

  const contract = JSON.parse(readFileSync(contractPath, "utf8"));
  const assertEq = (actual, expected, msg) => {
    if (actual !== expected)
      throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  };

  function buildNode(spec, message = "secret-internal-detail") {
    const cause = spec.cause ? buildNode(spec.cause, message) : undefined;
    const err = spec.children
      ? new AggregateError(
          spec.children.map((c) => buildNode(c, message)),
          message,
          cause !== undefined ? { cause } : undefined,
        )
      : new Error(message, cause !== undefined ? { cause } : undefined);
    return spec.code !== undefined ? core.identify(err, spec.code) : err;
  }

  let checks = 0;

  for (const tc of contract.identifyCases) {
    const err = new Error(tc.id);
    for (const step of tc.steps) {
      assertEq(core.identify(err, step.code), err, `identify/${tc.id} returns same error`);
      assertEq(core.isIdentified(err), step.expectIdentified, `identify/${tc.id} isIdentified`);
      assertEq(core.getErrorCode(err) ?? null, step.expectCode, `identify/${tc.id} getErrorCode`);
      checks++;
    }
  }

  for (const tc of contract.findCases) {
    let err;
    if (tc.kind === "node") {
      err = buildNode(tc.node);
      assertEq(core.getErrorCode(err) ?? null, tc.expectGetCode, `find/${tc.id} getErrorCode`);
    } else if (tc.kind === "depth-chain") {
      err = core.identify(new Error("leaf"), tc.leafCode);
      for (let i = 0; i < tc.depth; i++) err = new Error(`wrap-${i}`, { cause: err });
    } else if (tc.kind === "cycle") {
      if (tc.cycleType === "cause") {
        const a = new Error("a");
        const b = new Error("b", { cause: a });
        a.cause = b;
        err = a;
      } else {
        const agg = new AggregateError([], "cycle");
        agg.errors.push(agg, agg);
        err = agg;
      }
    }
    assertEq(core.findErrorCode(err) ?? null, tc.expectFindCode, `find/${tc.id} findErrorCode`);
    checks++;
  }

  const incidentRe = new RegExp(contract.incidentId.pattern);
  const id1 = core.createIncidentId();
  const id2 = core.createIncidentId();
  assertEq(id1.length, contract.incidentId.length, "incidentId length");
  if (!incidentRe.test(id1) || !incidentRe.test(id2)) throw new Error(`incidentId format mismatch: ${id1}, ${id2}`);
  if (id1 === id2) throw new Error("incidentId values should be distinct");
  checks++;

  for (const tc of contract.problemDetailsCases) {
    const err = buildNode(tc.node, "secret-internal-detail");
    const body = http.toProblemDetails(err, { status: tc.status });
    assertEq(body.type, "about:blank", `problem/${tc.id} type`);
    assertEq(body.status, tc.expectStatus, `problem/${tc.id} status`);
    assertEq(body.title, tc.expectTitle, `problem/${tc.id} title`);
    assertEq(body.code ?? null, tc.expectCode, `problem/${tc.id} code`);
    if (tc.expectCode === null && "code" in body) throw new Error(`problem/${tc.id} must omit code key`);
    if (!incidentRe.test(body.incidentId)) throw new Error(`problem/${tc.id} bad incidentId: ${body.incidentId}`);
    if (JSON.stringify(body).includes("secret-internal-detail")) throw new Error(`problem/${tc.id} leaked message`);
    checks++;
  }

  for (const tc of contract.attributesCases) {
    const err = buildNode(tc.node);
    const attrs = obs.errorAttributes(err);
    if (tc.expectCode === null) {
      assertEq(Object.keys(attrs).length, 0, `attributes/${tc.id} must be empty`);
    } else {
      assertEq(attrs[obs.CODE_ATTRIBUTE], tc.expectCode, `attributes/${tc.id} code`);
    }
    checks++;
  }

  return checks;
}

// ---------------------------------------------------------------------------
// Native runtime harnesses (stdlib-only, zero third-party test dependencies)
// ---------------------------------------------------------------------------

const PYTHON_HARNESS = String.raw`
import json, re, sys
from callsign import (
    CODE_ATTRIBUTE,
    create_incident_id,
    error_attributes,
    find_error_code,
    get_error_code,
    identify,
    is_identified,
    problem_details,
)

with open(sys.argv[1], encoding="utf-8") as f:
    contract = json.load(f)

has_exc_group = sys.version_info >= (3, 11)
capabilities = {"cause-cycle"}
if has_exc_group:
    capabilities.update({"multi-error", "multi-error-cycle", "cause-and-children"})

def build_node(node, msg="secret-internal-detail"):
    if "children" in node:
        err = ExceptionGroup(msg, [build_node(c, msg) for c in node["children"]])
        if "cause" in node:
            err.__cause__ = build_node(node["cause"], msg)
    else:
        err = ValueError(msg)
        if "cause" in node:
            err.__cause__ = build_node(node["cause"], msg)
    if "code" in node:
        identify(err, node["code"])
    return err

checks = 0
for tc in contract["identifyCases"]:
    err = ValueError(tc["id"])
    for step in tc["steps"]:
        assert identify(err, step["code"]) is err, tc["id"]
        assert is_identified(err) is step["expectIdentified"], tc["id"]
        assert get_error_code(err) == step["expectCode"], tc["id"]
        checks += 1

for tc in contract["findCases"]:
    if not all(r in capabilities for r in tc.get("requires", [])):
        continue
    kind = tc["kind"]
    if kind == "node":
        err = build_node(tc["node"])
        assert get_error_code(err) == tc.get("expectGetCode"), tc["id"]
    elif kind == "depth-chain":
        err = identify(ValueError("leaf"), tc["leafCode"])
        for i in range(tc["depth"]):
            nxt = RuntimeError(f"wrap-{i}")
            nxt.__cause__ = err
            err = nxt
    elif kind == "cycle":
        if tc["cycleType"] == "cause":
            a = ValueError("a")
            b = ValueError("b")
            a.__cause__ = b
            b.__cause__ = a
            err = a
        else:
            leaf = ValueError("leaf")
            grp = ExceptionGroup("cycle", [leaf])
            leaf.__cause__ = grp
            err = grp
    assert find_error_code(err) == tc["expectFindCode"], tc["id"]
    checks += 1

pat = re.compile(contract["incidentId"]["pattern"])
id1, id2 = create_incident_id(), create_incident_id()
assert len(id1) == contract["incidentId"]["length"] and pat.match(id1) and pat.match(id2) and id1 != id2
checks += 1

for tc in contract["problemDetailsCases"]:
    err = build_node(tc["node"], "secret-internal-detail")
    body = problem_details(err, status=tc["status"])
    assert body["type"] == "about:blank", tc["id"]
    assert body["status"] == tc["expectStatus"], tc["id"]
    assert body["title"] == tc["expectTitle"], tc["id"]
    if tc["expectCode"] is None:
        assert "code" not in body, tc["id"]
    else:
        assert body.get("code") == tc["expectCode"], tc["id"]
    assert pat.match(body["incidentId"]), tc["id"]
    assert "secret-internal-detail" not in json.dumps(body), tc["id"]
    checks += 1

for tc in contract["attributesCases"]:
    err = build_node(tc["node"])
    attrs = error_attributes(err)
    if tc["expectCode"] is None:
        assert attrs == {}, tc["id"]
    else:
        assert attrs == {CODE_ATTRIBUTE: tc["expectCode"]}, tc["id"]
    checks += 1

print(f"CHECKS {checks}")
`;

const GO_HARNESS = String.raw`package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"

	"github.com/EvanGribar/Callsign/runtimes/go/callsign"
)

type contractNode struct {
	Code     *string        @@json:"code"@@
	Cause    *contractNode  @@json:"cause"@@
	Children []contractNode @@json:"children"@@
}

type runtimeContract struct {
	IdentifyCases []struct {
		ID    string @@json:"id"@@
		Steps []struct {
			Code             string  @@json:"code"@@
			ExpectIdentified bool    @@json:"expectIdentified"@@
			ExpectCode       *string @@json:"expectCode"@@
		} @@json:"steps"@@
	} @@json:"identifyCases"@@
	FindCases []struct {
		ID             string        @@json:"id"@@
		Kind           string        @@json:"kind"@@
		Requires       []string      @@json:"requires"@@
		Node           *contractNode @@json:"node"@@
		Depth          int           @@json:"depth"@@
		LeafCode       string        @@json:"leafCode"@@
		CycleType      string        @@json:"cycleType"@@
		ExpectGetCode  *string       @@json:"expectGetCode"@@
		ExpectFindCode *string       @@json:"expectFindCode"@@
	} @@json:"findCases"@@
	IncidentID struct {
		Pattern string @@json:"pattern"@@
		Length  int    @@json:"length"@@
	} @@json:"incidentId"@@
	ProblemDetailsCases []struct {
		ID           string       @@json:"id"@@
		Node         contractNode @@json:"node"@@
		Status       int          @@json:"status"@@
		ExpectStatus int          @@json:"expectStatus"@@
		ExpectTitle  string       @@json:"expectTitle"@@
		ExpectCode   *string      @@json:"expectCode"@@
	} @@json:"problemDetailsCases"@@
	AttributesCases []struct {
		ID         string       @@json:"id"@@
		Node       contractNode @@json:"node"@@
		ExpectCode *string      @@json:"expectCode"@@
	} @@json:"attributesCases"@@
}

type selfLoop struct{}

func (e *selfLoop) Error() string { return "loop" }
func (e *selfLoop) Unwrap() error { return e }

type branchCycle struct {
	children []error
	calls    int
}

func (e *branchCycle) Error() string { return "branch-cycle" }
func (e *branchCycle) Unwrap() []error {
	e.calls++
	return e.children
}

type nonCompStruct struct {
	tags  []string
	inner error
}

func (e nonCompStruct) Error() string { return "non-comparable" }
func (e nonCompStruct) Unwrap() error { return e.inner }

func buildNode(n contractNode, msg string) error {
	var err error
	if len(n.Children) > 0 {
		children := make([]error, len(n.Children))
		for i, c := range n.Children {
			children[i] = buildNode(c, msg)
		}
		err = errors.Join(children...)
	} else if n.Cause != nil {
		err = fmt.Errorf("%s: %w", msg, buildNode(*n.Cause, msg))
	} else {
		err = errors.New(msg)
	}
	if n.Code != nil {
		err = callsign.Identify(err, *n.Code)
	}
	return err
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}

func checkOpt(got string, ok bool, want *string, ctx string) {
	if want == nil {
		if ok || got != "" {
			fail("%s: got (%q, %v), want none", ctx, got, ok)
		}
	} else if !ok || got != *want {
		fail("%s: got (%q, %v), want %q", ctx, got, ok, *want)
	}
}

func main() {
	data, err := os.ReadFile(os.Args[1])
	if err != nil {
		fail("read contract: %v", err)
	}
	var c runtimeContract
	if err := json.Unmarshal(data, &c); err != nil {
		fail("parse contract: %v", err)
	}

	caps := map[string]bool{
		"multi-error":       true,
		"cause-cycle":       true,
		"multi-error-cycle": true,
	}

	checks := 0
	for _, tc := range c.IdentifyCases {
		e := errors.New(tc.ID)
		for _, step := range tc.Steps {
			e = callsign.Identify(e, step.Code)
			if callsign.IsIdentified(e) != step.ExpectIdentified {
				fail("identify/%s: IsIdentified=%v want %v", tc.ID, callsign.IsIdentified(e), step.ExpectIdentified)
			}
			got, ok := callsign.GetErrorCode(e)
			checkOpt(got, ok, step.ExpectCode, "identify/"+tc.ID)
			checks++
		}
	}

	for _, tc := range c.FindCases {
		supported := true
		for _, req := range tc.Requires {
			if !caps[req] {
				supported = false
				break
			}
		}
		if !supported {
			continue
		}
		var e error
		switch tc.Kind {
		case "node":
			e = buildNode(*tc.Node, "secret-internal-detail")
			got, ok := callsign.GetErrorCode(e)
			checkOpt(got, ok, tc.ExpectGetCode, "find/"+tc.ID+" get")
		case "depth-chain":
			e = callsign.Identify(errors.New("leaf"), tc.LeafCode)
			for i := 0; i < tc.Depth; i++ {
				e = fmt.Errorf("wrap-%d: %w", i, e)
			}
		case "cycle":
			if tc.CycleType == "cause" {
				e = &selfLoop{}
			} else {
				a := &branchCycle{}
				b := &branchCycle{}
				a.children = []error{b, b, a}
				b.children = []error{a, a, b}
				got, ok := callsign.FindErrorCode(a)
				checkOpt(got, ok, tc.ExpectFindCode, "find/"+tc.ID)
				if a.calls != 1 || b.calls != 1 {
					fail("find/%s: expected linear traversal (1 call each), got a=%d b=%d", tc.ID, a.calls, b.calls)
				}
				checks++
				continue
			}
		}
		got, ok := callsign.FindErrorCode(e)
		checkOpt(got, ok, tc.ExpectFindCode, "find/"+tc.ID)
		checks++
	}

	// Non-comparable Go error value must not panic and still find wrapped code.
	nc := nonCompStruct{tags: []string{"x"}, inner: callsign.Identify(errors.New("inner"), "APP-8F29C2A1")}
	if got, ok := callsign.FindErrorCode(nc); !ok || got != "APP-8F29C2A1" {
		fail("non-comparable struct: got (%q, %v)", got, ok)
	}
	checks++

	re := regexp.MustCompile(c.IncidentID.Pattern)
	id1, id2 := callsign.CreateIncidentID(), callsign.CreateIncidentID()
	if len(id1) != c.IncidentID.Length || !re.MatchString(id1) || !re.MatchString(id2) || id1 == id2 {
		fail("incidentId failed: %q %q", id1, id2)
	}
	checks++

	for _, tc := range c.ProblemDetailsCases {
		e := buildNode(tc.Node, "secret-internal-detail")
		p := callsign.ProblemDetails(e, tc.Status)
		if p.Type != "about:blank" || p.Status != tc.ExpectStatus || p.Title != tc.ExpectTitle {
			fail("problem/%s: %+v", tc.ID, p)
		}
		if tc.ExpectCode == nil {
			if p.Code != "" {
				fail("problem/%s: expected empty code, got %q", tc.ID, p.Code)
			}
		} else if p.Code != *tc.ExpectCode {
			fail("problem/%s: code=%q want %q", tc.ID, p.Code, *tc.ExpectCode)
		}
		if !re.MatchString(p.IncidentID) {
			fail("problem/%s: bad incidentId %q", tc.ID, p.IncidentID)
		}
		raw, _ := json.Marshal(p)
		if strings.Contains(string(raw), "secret-internal-detail") {
			fail("problem/%s: leaked message", tc.ID)
		}
		if tc.ExpectCode == nil && strings.Contains(string(raw), "\"code\"") {
			fail("problem/%s: serialized JSON must omit code", tc.ID)
		}
		checks++
	}

	for _, tc := range c.AttributesCases {
		e := buildNode(tc.Node, "secret-internal-detail")
		attrs := callsign.Attributes(e)
		if tc.ExpectCode == nil {
			if len(attrs) != 0 {
				fail("attributes/%s: expected empty, got %v", tc.ID, attrs)
			}
		} else if attrs[callsign.CodeAttribute] != *tc.ExpectCode {
			fail("attributes/%s: got %v want %q", tc.ID, attrs, *tc.ExpectCode)
		}
		checks++
	}

	fmt.Printf("CHECKS %d\n", checks)
}
`.replaceAll("@@", "`");

const JAVA_HARNESS = String.raw`import io.github.evangribar.callsign.Callsign;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.regex.Pattern;

public class ConformanceMain {
  private static void assertEq(Object actual, Object expected, String msg) {
    if (!Objects.equals(actual, expected)) {
      throw new AssertionError(msg + ": expected " + expected + ", got " + actual);
    }
  }

  @SuppressWarnings("unchecked")
  private static RuntimeException buildNode(Map<String, Object> node, String msg) {
    RuntimeException err = node.containsKey("cause")
        ? new RuntimeException(msg, buildNode((Map<String, Object>) node.get("cause"), msg))
        : new RuntimeException(msg);
    if (node.containsKey("code")) {
      Callsign.identify(err, (String) node.get("code"));
    }
    return err;
  }

  @SuppressWarnings("unchecked")
  public static void main(String[] args) throws Exception {
    String raw = Files.readString(Path.of(args[0]), StandardCharsets.UTF_8);
    Map<String, Object> contract = (Map<String, Object>) new MiniJson(raw).parseValue();
    Set<String> caps = Set.of("cause-cycle");
    int checks = 0;

    for (Object item : (List<Object>) contract.get("identifyCases")) {
      Map<String, Object> tc = (Map<String, Object>) item;
      RuntimeException err = new RuntimeException((String) tc.get("id"));
      for (Object s : (List<Object>) tc.get("steps")) {
        Map<String, Object> step = (Map<String, Object>) s;
        if (Callsign.identify(err, (String) step.get("code")) != err) throw new AssertionError("identity");
        assertEq(Callsign.isIdentified(err), step.get("expectIdentified"), "identify/" + tc.get("id"));
        assertEq(Callsign.getErrorCode(err), step.get("expectCode"), "identify/" + tc.get("id"));
        checks++;
      }
    }

    for (Object item : (List<Object>) contract.get("findCases")) {
      Map<String, Object> tc = (Map<String, Object>) item;
      List<Object> reqs = (List<Object>) tc.getOrDefault("requires", List.of());
      if (!reqs.stream().allMatch(r -> caps.contains((String) r))) continue;
      String kind = (String) tc.get("kind");
      RuntimeException err;
      if ("node".equals(kind)) {
        err = buildNode((Map<String, Object>) tc.get("node"), "secret-internal-detail");
        assertEq(Callsign.getErrorCode(err), tc.get("expectGetCode"), "find/" + tc.get("id"));
      } else if ("depth-chain".equals(kind)) {
        err = Callsign.identify(new RuntimeException("leaf"), (String) tc.get("leafCode"));
        int depth = ((Number) tc.get("depth")).intValue();
        for (int i = 0; i < depth; i++) err = new RuntimeException("wrap-" + i, err);
      } else {
        RuntimeException a = new RuntimeException("a");
        RuntimeException b = new RuntimeException("b", a);
        a.initCause(b);
        err = a;
      }
      assertEq(Callsign.findErrorCode(err), tc.get("expectFindCode"), "find/" + tc.get("id"));
      checks++;
    }

    Map<String, Object> incSpec = (Map<String, Object>) contract.get("incidentId");
    Pattern pat = Pattern.compile((String) incSpec.get("pattern"));
    int incLen = ((Number) incSpec.get("length")).intValue();
    String id1 = Callsign.createIncidentId();
    String id2 = Callsign.createIncidentId();
    assertEq(id1.length(), incLen, "incidentId length");
    if (!pat.matcher(id1).matches() || !pat.matcher(id2).matches() || id1.equals(id2)) {
      throw new AssertionError("incidentId failed: " + id1 + " " + id2);
    }
    checks++;

    for (Object item : (List<Object>) contract.get("problemDetailsCases")) {
      Map<String, Object> tc = (Map<String, Object>) item;
      RuntimeException err = buildNode((Map<String, Object>) tc.get("node"), "secret-internal-detail");
      Map<String, Object> body = Callsign.problemDetails(err, ((Number) tc.get("status")).intValue());
      assertEq(body.get("type"), "about:blank", "problem/" + tc.get("id") + " type");
      assertEq(body.get("status"), ((Number) tc.get("expectStatus")).intValue(), "problem/" + tc.get("id") + " status");
      assertEq(body.get("title"), tc.get("expectTitle"), "problem/" + tc.get("id") + " title");
      String expectCode = (String) tc.get("expectCode");
      if (expectCode == null) {
        if (body.containsKey("code")) throw new AssertionError("problem/" + tc.get("id") + " must omit code");
      } else {
        assertEq(body.get("code"), expectCode, "problem/" + tc.get("id") + " code");
      }
      String iid = (String) body.get("incidentId");
      if (iid == null || !pat.matcher(iid).matches()) throw new AssertionError("bad incidentId: " + iid);
      if (body.toString().contains("secret-internal-detail")) throw new AssertionError("leaked message");
      checks++;
    }

    for (Object item : (List<Object>) contract.get("attributesCases")) {
      Map<String, Object> tc = (Map<String, Object>) item;
      RuntimeException err = buildNode((Map<String, Object>) tc.get("node"), "secret-internal-detail");
      Map<String, String> attrs = Callsign.attributes(err);
      String expectCode = (String) tc.get("expectCode");
      if (expectCode == null) {
        if (!attrs.isEmpty()) throw new AssertionError("attributes/" + tc.get("id") + " not empty");
      } else {
        assertEq(attrs.get(Callsign.CODE_ATTRIBUTE), expectCode, "attributes/" + tc.get("id"));
      }
      checks++;
    }

    System.out.println("CHECKS " + checks);
  }

  private static final class MiniJson {
    private final String s;
    private int i;
    MiniJson(String s) { this.s = s; }
    Object parseValue() {
      skipWs();
      char c = s.charAt(i);
      if (c == '{') return parseObject();
      if (c == '[') return parseArray();
      if (c == '"') return parseString();
      if (c == 't') { i += 4; return Boolean.TRUE; }
      if (c == 'f') { i += 5; return Boolean.FALSE; }
      if (c == 'n') { i += 4; return null; }
      int start = i;
      while (i < s.length() && (Character.isDigit(s.charAt(i)) || s.charAt(i) == '-')) i++;
      return Integer.parseInt(s.substring(start, i));
    }
    private Map<String, Object> parseObject() {
      Map<String, Object> map = new LinkedHashMap<>();
      i++;
      skipWs();
      if (s.charAt(i) == '}') { i++; return map; }
      while (true) {
        skipWs();
        String key = parseString();
        skipWs();
        i++;
        map.put(key, parseValue());
        skipWs();
        if (s.charAt(i) == ',') { i++; } else { i++; return map; }
      }
    }
    private List<Object> parseArray() {
      List<Object> list = new ArrayList<>();
      i++;
      skipWs();
      if (s.charAt(i) == ']') { i++; return list; }
      while (true) {
        list.add(parseValue());
        skipWs();
        if (s.charAt(i) == ',') { i++; } else { i++; return list; }
      }
    }
    private String parseString() {
      i++;
      StringBuilder sb = new StringBuilder();
      while (s.charAt(i) != '"') {
        char c = s.charAt(i++);
        if (c == '\\') {
          char esc = s.charAt(i++);
          if (esc == 'n') sb.append('\n');
          else if (esc == 't') sb.append('\t');
          else sb.append(esc);
        } else {
          sb.append(c);
        }
      }
      i++;
      return sb.toString();
    }
    private void skipWs() {
      while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++;
    }
  }
}
`;

const CSHARP_HARNESS = String.raw`using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using CallsignRuntime;

static class ConformanceProgram
{
    static void AssertEq<T>(T actual, T expected, string msg)
    {
        if (!EqualityComparer<T>.Default.Equals(actual, expected))
            throw new Exception($"{msg}: expected {expected}, got {actual}");
    }

    static Exception BuildNode(JsonElement node, string msg = "secret-internal-detail")
    {
        Exception err;
        if (node.TryGetProperty("children", out var childrenEl))
        {
            var list = new List<Exception>();
            foreach (var child in childrenEl.EnumerateArray()) list.Add(BuildNode(child, msg));
            err = new AggregateException(msg, list);
        }
        else if (node.TryGetProperty("cause", out var causeEl))
        {
            err = new Exception(msg, BuildNode(causeEl, msg));
        }
        else
        {
            err = new Exception(msg);
        }
        if (node.TryGetProperty("code", out var codeEl))
        {
            Callsign.Identify(err, codeEl.GetString());
        }
        return err;
    }

    public static void Main(string[] args)
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(args[0]));
        var root = doc.RootElement;
        var caps = new HashSet<string> { "multi-error", "cause-cycle", "multi-error-cycle" };
        var checks = 0;

        foreach (var tc in root.GetProperty("identifyCases").EnumerateArray())
        {
            var id = tc.GetProperty("id").GetString();
            var err = new InvalidOperationException(id);
            foreach (var step in tc.GetProperty("steps").EnumerateArray())
            {
                var returned = Callsign.Identify(err, step.GetProperty("code").GetString());
                if (!ReferenceEquals(err, returned)) throw new Exception($"identify/{id}: not same ref");
                AssertEq(Callsign.IsIdentified(err), step.GetProperty("expectIdentified").GetBoolean(), $"identify/{id}");
                AssertEq(Callsign.GetErrorCode(err), step.GetProperty("expectCode").GetString(), $"identify/{id}");
                checks++;
            }
        }

        var innerField = typeof(Exception).GetField("_innerException", BindingFlags.Instance | BindingFlags.NonPublic);
        foreach (var tc in root.GetProperty("findCases").EnumerateArray())
        {
            var supported = true;
            foreach (var req in tc.GetProperty("requires").EnumerateArray())
            {
                if (!caps.Contains(req.GetString())) { supported = false; break; }
            }
            if (!supported) continue;

            var id = tc.GetProperty("id").GetString();
            var kind = tc.GetProperty("kind").GetString();
            Exception err;
            if (kind == "node")
            {
                err = BuildNode(tc.GetProperty("node"));
                AssertEq(Callsign.GetErrorCode(err), tc.GetProperty("expectGetCode").GetString(), $"find/{id} get");
            }
            else if (kind == "depth-chain")
            {
                err = Callsign.Identify(new Exception("leaf"), tc.GetProperty("leafCode").GetString());
                var depth = tc.GetProperty("depth").GetInt32();
                for (var i = 0; i < depth; i++) err = new Exception($"wrap-{i}", err);
            }
            else
            {
                if (tc.GetProperty("cycleType").GetString() == "cause")
                {
                    var a = new Exception("a");
                    var b = new Exception("b", a);
                    innerField?.SetValue(a, b);
                    err = a;
                }
                else
                {
                    var leaf = new Exception("leaf");
                    var agg = new AggregateException("cycle", leaf);
                    innerField?.SetValue(leaf, agg);
                    err = agg;
                }
            }
            AssertEq(Callsign.FindErrorCode(err), tc.GetProperty("expectFindCode").GetString(), $"find/{id}");
            checks++;
        }

        var incSpec = root.GetProperty("incidentId");
        var pat = new Regex(incSpec.GetProperty("pattern").GetString());
        var incLen = incSpec.GetProperty("length").GetInt32();
        var id1 = Callsign.CreateIncidentId();
        var id2 = Callsign.CreateIncidentId();
        AssertEq(id1.Length, incLen, "incidentId length");
        if (!pat.IsMatch(id1) || !pat.IsMatch(id2) || id1 == id2)
            throw new Exception($"incidentId failed: {id1} {id2}");
        checks++;

        foreach (var tc in root.GetProperty("problemDetailsCases").EnumerateArray())
        {
            var id = tc.GetProperty("id").GetString();
            var err = BuildNode(tc.GetProperty("node"), "secret-internal-detail");
            var body = Callsign.ProblemDetails(err, tc.GetProperty("status").GetInt32());
            AssertEq((string)body["type"], "about:blank", $"problem/{id} type");
            AssertEq((int)body["status"], tc.GetProperty("expectStatus").GetInt32(), $"problem/{id} status");
            AssertEq((string)body["title"], tc.GetProperty("expectTitle").GetString(), $"problem/{id} title");
            var expectCode = tc.GetProperty("expectCode").GetString();
            if (expectCode == null)
            {
                if (body.ContainsKey("code")) throw new Exception($"problem/{id} must omit code");
            }
            else
            {
                AssertEq((string)body["code"], expectCode, $"problem/{id} code");
            }
            var iid = (string)body["incidentId"];
            if (!pat.IsMatch(iid)) throw new Exception($"problem/{id} bad incidentId: {iid}");
            if (JsonSerializer.Serialize(body).Contains("secret-internal-detail"))
                throw new Exception($"problem/{id} leaked message");
            checks++;
        }

        foreach (var tc in root.GetProperty("attributesCases").EnumerateArray())
        {
            var id = tc.GetProperty("id").GetString();
            var err = BuildNode(tc.GetProperty("node"));
            var attrs = Callsign.Attributes(err);
            var expectCode = tc.GetProperty("expectCode").GetString();
            if (expectCode == null)
            {
                AssertEq(attrs.Count, 0, $"attributes/{id} empty");
            }
            else
            {
                AssertEq((string)attrs[Callsign.CodeAttribute], expectCode, $"attributes/{id}");
            }
            checks++;
        }

        Console.WriteLine($"CHECKS {checks}");
    }
}
`;

const PHP_HARNESS = String.raw`<?php
declare(strict_types=1);
require_once getenv('CALLSIGN_PHP_RUNTIME');

use function Callsign\{identify, get_error_code, find_error_code, is_identified, create_incident_id, problem_details, attributes};
use const Callsign\CODE_ATTRIBUTE;

$contract = json_decode(file_get_contents($argv[1]), true, 512, JSON_THROW_ON_ERROR);
$caps = ['cause-cycle' => true];

function check(bool $cond, string $msg): void {
    if (!$cond) {
        fwrite(STDERR, "FAIL: $msg\n");
        exit(1);
    }
}

function build_node(array $node, string $msg = 'secret-internal-detail'): Throwable {
    $cause = isset($node['cause']) ? build_node($node['cause'], $msg) : null;
    $err = new RuntimeException($msg, 0, $cause);
    if (array_key_exists('code', $node)) {
        identify($err, $node['code']);
    }
    return $err;
}

$checks = 0;
foreach ($contract['identifyCases'] as $tc) {
    $err = new RuntimeException($tc['id']);
    foreach ($tc['steps'] as $step) {
        check(identify($err, $step['code']) === $err, "identify/{$tc['id']} identity");
        check(is_identified($err) === $step['expectIdentified'], "identify/{$tc['id']} is_identified");
        check(get_error_code($err) === $step['expectCode'], "identify/{$tc['id']} get_error_code");
        $checks++;
    }
}

foreach ($contract['findCases'] as $tc) {
    $supported = true;
    foreach ($tc['requires'] ?? [] as $req) {
        if (!isset($caps[$req])) { $supported = false; break; }
    }
    if (!$supported) continue;
    $kind = $tc['kind'];
    if ($kind === 'node') {
        $err = build_node($tc['node']);
        check(get_error_code($err) === ($tc['expectGetCode'] ?? null), "find/{$tc['id']} get");
    } elseif ($kind === 'depth-chain') {
        $err = identify(new RuntimeException('leaf'), $tc['leafCode']);
        for ($i = 0; $i < $tc['depth']; $i++) $err = new RuntimeException("wrap-$i", 0, $err);
    } else {
        $a = new RuntimeException('a');
        $b = new RuntimeException('b', 0, $a);
        $prev = new ReflectionProperty(Exception::class, 'previous');
        $prev->setValue($a, $b);
        $err = $a;
    }
    check(find_error_code($err) === $tc['expectFindCode'], "find/{$tc['id']}");
    $checks++;
}

$pat = '/' . $contract['incidentId']['pattern'] . '/';
$id1 = create_incident_id();
$id2 = create_incident_id();
check(strlen($id1) === $contract['incidentId']['length'] && preg_match($pat, $id1) === 1 && preg_match($pat, $id2) === 1 && $id1 !== $id2, 'incidentId');
$checks++;

foreach ($contract['problemDetailsCases'] as $tc) {
    $err = build_node($tc['node'], 'secret-internal-detail');
    $body = problem_details($err, $tc['status']);
    check($body['type'] === 'about:blank', "problem/{$tc['id']} type");
    check($body['status'] === $tc['expectStatus'], "problem/{$tc['id']} status");
    check($body['title'] === $tc['expectTitle'], "problem/{$tc['id']} title");
    if ($tc['expectCode'] === null) {
        check(!array_key_exists('code', $body), "problem/{$tc['id']} omit code");
    } else {
        check(($body['code'] ?? null) === $tc['expectCode'], "problem/{$tc['id']} code");
    }
    check(preg_match($pat, $body['incidentId']) === 1, "problem/{$tc['id']} incidentId");
    check(!str_contains(json_encode($body), 'secret-internal-detail'), "problem/{$tc['id']} no leak");
    $checks++;
}

foreach ($contract['attributesCases'] as $tc) {
    $err = build_node($tc['node']);
    $attrs = attributes($err);
    if ($tc['expectCode'] === null) {
        check($attrs === [], "attributes/{$tc['id']} empty");
    } else {
        check($attrs === [CODE_ATTRIBUTE => $tc['expectCode']], "attributes/{$tc['id']}");
    }
    $checks++;
}

echo "CHECKS $checks\n";
`;

const RUBY_HARNESS = String.raw`# frozen_string_literal: true
require "json"
require "callsign"

contract = JSON.parse(File.read(ARGV[0]))
caps = { "cause-cycle" => true }

class LinkedError < StandardError
  attr_accessor :cause
end

def check(cond, msg)
  return if cond

  warn "FAIL: #{msg}"
  exit 1
end

def build_node(node, msg = "secret-internal-detail")
  err = LinkedError.new(msg)
  err.cause = build_node(node["cause"], msg) if node.key?("cause")
  Callsign.identify(err, node["code"]) if node.key?("code")
  err
end

checks = 0
contract["identifyCases"].each do |tc|
  err = RuntimeError.new(tc["id"])
  tc["steps"].each do |step|
    check(Callsign.identify(err, step["code"]).equal?(err), "identify/#{tc['id']} identity")
    check(Callsign.identified?(err) == step["expectIdentified"], "identify/#{tc['id']} identified?")
    check(Callsign.get_error_code(err) == step["expectCode"], "identify/#{tc['id']} get_error_code")
    checks += 1
  end
end

contract["findCases"].each do |tc|
  next unless (tc["requires"] || []).all? { |r| caps[r] }

  case tc["kind"]
  when "node"
    err = build_node(tc["node"])
    check(Callsign.get_error_code(err) == tc["expectGetCode"], "find/#{tc['id']} get")
  when "depth-chain"
    err = Callsign.identify(LinkedError.new("leaf"), tc["leafCode"])
    tc["depth"].times do |i|
      nxt = LinkedError.new("wrap-#{i}")
      nxt.cause = err
      err = nxt
    end
  when "cycle"
    a = LinkedError.new("a")
    b = LinkedError.new("b")
    a.cause = b
    b.cause = a
    err = a
  end
  check(Callsign.find_error_code(err) == tc["expectFindCode"], "find/#{tc['id']}")
  checks += 1
end

pat = Regexp.new(contract["incidentId"]["pattern"])
id1 = Callsign.create_incident_id
id2 = Callsign.create_incident_id
check(id1.length == contract["incidentId"]["length"] && pat.match?(id1) && pat.match?(id2) && id1 != id2, "incidentId")
checks += 1

contract["problemDetailsCases"].each do |tc|
  err = build_node(tc["node"], "secret-internal-detail")
  body = Callsign.problem_details(err, status: tc["status"])
  check(body["type"] == "about:blank", "problem/#{tc['id']} type")
  check(body["status"] == tc["expectStatus"], "problem/#{tc['id']} status")
  check(body["title"] == tc["expectTitle"], "problem/#{tc['id']} title")
  if tc["expectCode"].nil?
    check(!body.key?("code"), "problem/#{tc['id']} omit code")
  else
    check(body["code"] == tc["expectCode"], "problem/#{tc['id']} code")
  end
  check(pat.match?(body["incidentId"]), "problem/#{tc['id']} incidentId")
  check(!JSON.generate(body).include?("secret-internal-detail"), "problem/#{tc['id']} no leak")
  checks += 1
end

contract["attributesCases"].each do |tc|
  err = build_node(tc["node"])
  attrs = Callsign.attributes(err)
  if tc["expectCode"].nil?
    check(attrs.empty?, "attributes/#{tc['id']} empty")
  else
    check(attrs == { Callsign::CODE_ATTRIBUTE => tc["expectCode"] }, "attributes/#{tc['id']}")
  end
  checks += 1
end

puts "CHECKS #{checks}"
`;

function parseChecks(output) {
  const m = /^CHECKS (\d+)\s*$/m.exec(output);
  if (!m) throw new Error(`harness did not report CHECKS count:\n${output}`);
  return Number.parseInt(m[1], 10);
}

const RUNTIMES = {
  js: {
    tool: () => process.execPath,
    run: async () => runJs(),
  },
  python: {
    tool: () => which("python3", "CALLSIGN_PYTHON") ?? which("python"),
    run: (dir, py) => {
      const script = join(dir, "conformance.py");
      writeFileSync(script, PYTHON_HARNESS);
      const out = run(py, [script, contractPath], {
        cwd: dir,
        env: { ...process.env, PYTHONPATH: join(runtimesDir, "python/src") },
      });
      return parseChecks(out);
    },
  },
  go: {
    tool: () => which("go", "CALLSIGN_GO"),
    run: (dir, go) => {
      writeFileSync(
        join(dir, "go.mod"),
        `module conformance\n\ngo 1.21\n\nrequire github.com/EvanGribar/Callsign/runtimes/go/callsign v0.0.0\n\nreplace github.com/EvanGribar/Callsign/runtimes/go/callsign => ${join(runtimesDir, "go/callsign").replaceAll("\\", "/")}\n`,
      );
      writeFileSync(join(dir, "main.go"), GO_HARNESS);
      const out = run(go, ["run", ".", contractPath], { cwd: dir });
      return parseChecks(out);
    },
  },
  java: {
    tool: () => (javaTool("javac") && javaTool("java") ? javaTool("javac") : null),
    run: (dir, javac) => {
      const outDir = join(dir, "out");
      const mainFile = join(dir, "ConformanceMain.java");
      writeFileSync(mainFile, JAVA_HARNESS);
      run(javac, ["-d", outDir, ...javaSources(join(runtimesDir, "jvm/src/main/java")), mainFile]);
      const out = run(javaTool("java"), ["-cp", outDir, "ConformanceMain", contractPath]);
      return parseChecks(out);
    },
  },
  csharp: {
    tool: () => which("dotnet", "CALLSIGN_DOTNET"),
    run: (dir, dotnet) => {
      const tfm = detectDotnetTfm(dotnet);
      const csproj = join(dir, "Conformance.csproj");
      writeFileSync(
        csproj,
        `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>${tfm}</TargetFramework>
    <ImplicitUsings>disable</ImplicitUsings>
    <Nullable>disable</Nullable>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="${join(runtimesDir, "dotnet/src/Callsign.Runtime/Callsign.Runtime.csproj")}" />
  </ItemGroup>
</Project>
`,
      );
      writeFileSync(join(dir, "Program.cs"), CSHARP_HARNESS);
      const out = run(dotnet, ["run", "--project", csproj, "--", contractPath], {
        cwd: dir,
        env: { ...process.env, DOTNET_NOLOGO: "1", DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
      });
      return parseChecks(out);
    },
  },
  php: {
    tool: () => which("php", "CALLSIGN_PHP"),
    run: (dir, php) => {
      const script = join(dir, "conformance.php");
      writeFileSync(script, PHP_HARNESS);
      const out = run(php, [script, contractPath], {
        cwd: dir,
        env: { ...process.env, CALLSIGN_PHP_RUNTIME: join(runtimesDir, "php/src/callsign.php") },
      });
      return parseChecks(out);
    },
  },
  ruby: {
    tool: () => which("ruby", "CALLSIGN_RUBY"),
    run: (dir, ruby) => {
      const script = join(dir, "conformance.rb");
      writeFileSync(script, RUBY_HARNESS);
      const out = run(ruby, ["-I", join(runtimesDir, "ruby/lib"), script, contractPath], { cwd: dir });
      return parseChecks(out);
    },
  },
};

let failed = 0;
let skipped = 0;
for (const [name, runtime] of Object.entries(RUNTIMES)) {
  if (only.length && !only.includes(name)) continue;
  const tool = runtime.tool();
  if (!tool) {
    if (requireAll) {
      failed++;
      console.error(`✗ ${name}: no toolchain found`);
    } else {
      skipped++;
      console.log(`- ${name}: skipped (no toolchain found)`);
    }
    continue;
  }
  const dir = mkdtempSync(join(tmpdir(), `callsign-conformance-${name}-`));
  try {
    const checks = await runtime.run(dir, tool);
    console.log(`✓ ${name}: ${checks} shared conformance checks passed`);
  } catch (err) {
    failed++;
    console.error(`✗ ${name}: ${err.message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(
  failed
    ? `${failed} runtime(s) failed conformance`
    : `All runtimes passed conformance${skipped ? ` (${skipped} skipped for lack of a toolchain)` : ""}`,
);
process.exit(failed ? 1 : 0);
