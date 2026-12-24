/**
 * Failure candidates (report only).
 *
 * Callsign gives codes to errors the program creates. This module looks at the
 * places where a program *observes* that something failed and carries on:
 * a `catch` block that swallows, defaults over or only logs the failure; an
 * HTTP request that came back not-ok without being thrown; a server response
 * with a 5xx status. Each such place is a failure site. Whether it matters is
 * a judgment, so every site is classified:
 *
 * - failure-candidate: a dependency (network, database, queue, payment, ...)
 *   failed and the program moved on. Worth a persistent identity.
 * - expected-outcome: normal control flow that only looks like an error (a
 *   parse or feature probe, a pass-through wrapper, a documented fallback, a
 *   health check, a central error handler). Never needs a code or an annotation.
 *
 * Nothing here edits source, touches the registry or fails `check`. The
 * classification is a heuristic read of the syntax tree (no type checker, no
 * network, no AI), so each site also says why and how sure it is.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { forEachChild, staticString, unwrapTs, walk, type Node } from "./ast.js";
import type { LoadedConfig } from "./config.js";
import { discoverFiles } from "./discover.js";
import { enclosingSymbol, parseAst } from "./parse-options.js";
import { languageOf } from "./languages/catalog.js";

export type FailurePattern = "catch-block" | "failed-http-request" | "server-5xx-response";
export type FailureHandling = "empty" | "default-value" | "log-only" | "surfaced" | "not-ok-branch" | "5xx-response";
/**
 * How soon a candidate deserves a look. `primary`: the failure is swallowed (ignored, defaulted or only
 * logged) around a recognized dependency. `secondary`: it is surfaced (wrapped and rethrown, shown to the
 * user, reported to a tracker) or swallowed where it may well be optional. A failure site either way.
 */
export type FailurePriority = "primary" | "secondary";
export type FailureClassification = "failure-candidate" | "expected-outcome";
export type FailureConfidence = "high" | "medium" | "low";
export type FailureDependency =
  | "network"
  | "database"
  | "cache"
  | "queue"
  | "payment"
  | "storage"
  | "messaging"
  | "filesystem"
  | "process"
  | "unknown"
  | "probe"
  | "none";
export type FailureEvidence =
  | "logs-error"
  | "shows-user-message"
  | "returns-message"
  | "returns-failure-result"
  | "responds-with-5xx"
  | "author-comment";

export interface FailureSite {
  file: string;
  line: number;
  column: number;
  symbol: string | null;
  pattern: FailurePattern;
  handling: FailureHandling;
  classification: FailureClassification;
  /** Review priority; expected outcomes are always `secondary`. */
  priority: FailurePriority;
  confidence: FailureConfidence;
  /** What the guarded code talks to, as far as the syntax shows. */
  dependency: FailureDependency;
  /** The main guarded call (`stripe.invoices.list`), when there is one. Truncated. */
  guarded: string | null;
  /** Why it was classified this way: plain sentences. */
  reasons: string[];
  /** Context seen at the site. Evidence only: it never changes the classification. */
  evidence: FailureEvidence[];
}

export interface FailureSummary {
  filesAnalyzed: number;
  catchBlocks: number;
  /** Catch blocks that rethrow or do real work with the error: not silent, so not reported. */
  handledCatches: number;
  /** `!res.ok` checks that throw, so the throw already carries a code. */
  throwingHttpChecks: number;
  /** Sites on a line with `// callsign-ignore`. */
  ignored: number;
  failureCandidates: number;
  /** Of the candidates, how many are secondary priority. */
  secondaryCandidates: number;
  expectedOutcomes: number;
  byPattern: Record<FailurePattern, { candidates: number; expected: number }>;
  byConfidence: Record<FailureConfidence, number>;
}

export interface FailureReport {
  summary: FailureSummary;
  sites: FailureSite[];
  problems: { file: string; message: string }[];
}

// ---------------------------------------------------------------- vocabulary

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
const NON_SHIPPED = /(^|\/)(__tests__|__mocks__|tests?|e2e|cypress|fixtures|stories)\/|\.(test|spec|stories|d)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;
/** Prose that says a function returns nothing (or a default) when it cannot load: documented, intentional. */
const DOCUMENTED_NULL = /\b(?:returns?|resolves? (?:to|with)|yields?)\s+(?:null|undefined|an empty|a default)\b|\bnull\b[^.\n]{0,50}\b(?:if|when)\b[^.\n]{0,40}(?:can'?t|cannot|fail|unavailable|unable|error|load)|\bcan be (?:missing|null|undefined)\b/i;
const INTENT = /\b(best[- ]effort|fall(?:s|ing)?[- ]?back|graceful(?:ly)?|non-?critical|not critical|cosmetic|(?:just |safe to )?ignore[sd]?|swallow|no-?op|nothing to do|can be null|optional|expected|handled (?:below|elsewhere|by|in)|doesn't matter|does not matter)\b/i;

const LOG = /^(?:console|logger|log|Logger|pino|winston|this\.logger|this\.log|[A-Za-z_]+\.logger|[A-Za-z_]+Logger)(?:\.|$)/;
const TRACKER = /(?:^|\.)(?:captureException|captureMessage|reportError|notifyError)$|^(?:Sentry|Bugsnag|Rollbar|Honeybadger|rollbar|bugsnag|honeybadger)\./;
const USER_MESSAGE = /^(?:toast(?:\.(?:error|warning|warn))?|Toast\.error|message\.error|notify\.error|showError(?:Toast)?|enqueueSnackbar|notifications\.show|alert|window\.alert|set[A-Za-z]*Error[A-Za-z]*)$/;

/** Calls whose failure is the normal "no" answer: parsing, feature detection, storage, user cancellation. */
const PROBE = [
  /^JSON\.(?:parse|stringify)$/,
  /^(?:decodeURI|decodeURIComponent|encodeURI|encodeURIComponent|atob|btoa|structuredClone)$/,
  /^(?:new )?URL(?:\.canParse)?$/,
  /^(?:new )?(?:URLSearchParams|RegExp|Intl\.[A-Za-z]+|Path2D|TextDecoder|TextEncoder|Date)$/,
  /^(?:window\.|globalThis\.|self\.)?(?:localStorage|sessionStorage)\./,
  /^(?:window\.)?matchMedia$/,
  /^navigator\.(?:clipboard|share|canShare|vibrate|permissions|mediaDevices|serviceWorker|storage|wakeLock|geolocation)/,
  /^(?:window\.)?document\.fonts\./,
  /^document\.(?:execCommand|queryCommandSupported)$/,
  /(?:^|\.)(?:getContext|requestFullscreen|exitFullscreen|requestPointerLock|play|focus|blur|select|scrollIntoView|showPicker|setPointerCapture|releasePointerCapture)$/,
  /^(?:dns|dnsPromises)\.(?:promises\.)?(?:resolve\w*|lookup\w*|reverse)$/,
  /^require\.resolve$/,
  /^import$/,
  /^Buffer\.from$/,
  /^(?:fs\.)?(?:existsSync|accessSync|access|statSync|lstatSync)$/,
];

/** Small helpers that cannot fail in a way that matters; ignored when deciding what a try block guards. */
const TRIVIAL = /(?:^|\.)(?:toString|trim|split|join|slice|map|filter|reduce|includes|startsWith|endsWith|push|pop|replace|replaceAll|toLowerCase|toUpperCase|indexOf|keys|values|entries|freeze|isArray|min|max|floor|ceil|round|abs|parseInt|parseFloat|Number|String|Boolean|Symbol|forEach|some|every|concat|flat|flatMap|sort|reverse|padStart|padEnd|repeat|substring|substr|charAt|isNaN|isFinite|isInteger)$/;

const DEPENDENCIES: [FailureDependency, RegExp][] = [
  ["payment", /(?:^|\.)(?:stripe|paypal|braintree|paddle|lemonsqueezy|plaid)(?:\.|$)/i],
  ["database", /(?:^|\.)(?:prisma|db|database|knex|sequelize|mongoose|mongo|pg|pool|drizzle|supabase|firestore|typeorm|entityManager|sql|dataSource|[a-z]*(?:repository|repo|Model))(?:\.|$)|(?:^|\.)\$(?:queryRaw|executeRaw|transaction)\b|\.(?:findOne|findAll|findById|findByPk|findUnique|findFirst|findMany|createMany|updateMany|upsert|destroy|insertInto|aggregate)$/i],
  ["cache", /(?:^|\.)(?:redis|ioredis|memcached|cache|kv|ephemeralClient|defaultClient)(?:\.|$)/i],
  ["queue", /(?:^|\.)(?:queue|bull|bullmq|sqs|sns|pubsub|kafka|amqp|inngest|qstash|jobs?|scheduler|workflow)(?:\.|$)/i],
  ["storage", /(?:^|\.)(?:s3|bucket|blob|gcs|r2|fileStorage)(?:\.|$)/i],
  ["messaging", /(?:^|\.)(?:mailer|transporter|sendgrid|resend|twilio|postmark|slack|webhooks?|send[A-Za-z]*(?:webhook|email|mail|sms|notification)s?|apprise|notifier)(?:\.|$)/i],
  ["network", /^(?:fetch|axios|got|ky|superagent|request|undici|fetchJson|safeFetch|http|https)(?:\.|$)|(?:^|\.)(?:fetch|axios|openai|anthropic|api|apiClient|client\.request)(?:\.|$)|^new (?:WebSocket|XMLHttpRequest|EventSource)$/i],
  ["filesystem", /^(?:fs|fse|fsp|fsPromises|promises|rimraf|mkdirp|readFile|writeFile|readdir|mkdir|unlink|rename|copyFile)(?:\.|$)/],
  ["process", /^(?:exec|execFile|execFileSync|execSync|spawn|spawnSync|fork|execa|child_process)(?:\.|$)|(?:^|\.)(?:execa|spawn)$/],
];
const DEPENDENCY_ORDER: FailureDependency[] = ["payment", "database", "network", "queue", "messaging", "storage", "process", "cache", "filesystem"];

// ---------------------------------------------------------------- helpers

function chainOf(node: Node | undefined, src: string): string {
  if (!node) return "<expr>";
  const n = unwrapTs(node);
  switch (n.type) {
    case "Identifier":
      return n.name;
    case "ThisExpression":
      return "this";
    case "Import":
      return "import";
    case "MemberExpression":
    case "OptionalMemberExpression": {
      const prop = n.computed ? (staticString(n.property) ?? "[]") : (n.property?.name ?? n.property?.id?.name ?? "?");
      return `${chainOf(n.object, src)}.${prop}`;
    }
    case "CallExpression":
    case "OptionalCallExpression":
      return `${chainOf(n.callee, src)}()`;
    case "NewExpression":
      return `new ${chainOf(n.callee, src)}`;
    case "AwaitExpression":
      return chainOf(n.argument, src);
    case "TaggedTemplateExpression":
      return chainOf(n.tag, src);
    default:
      return "<expr>";
  }
}

const isLiteralDefault = (node: Node | null | undefined): boolean => {
  if (!node) return true;
  const n = unwrapTs(node);
  switch (n.type) {
    case "NullLiteral":
    case "BooleanLiteral":
    case "NumericLiteral":
    case "StringLiteral":
    case "BigIntLiteral":
      return true;
    case "Identifier":
      return n.name === "undefined" || n.name === "NaN";
    case "ArrayExpression":
      return n.elements.length === 0;
    case "ObjectExpression":
      return n.properties.length === 0;
    case "UnaryExpression":
      return n.argument.type === "NumericLiteral";
    case "TemplateLiteral":
      return n.expressions.length === 0;
    default:
      return false;
  }
};

/** Visit nodes below `root`, without entering nested functions unless `intoFunctions`. */
function visit(root: Node | Node[] | null | undefined, fn: (n: Node) => void, intoFunctions = false): void {
  const roots = Array.isArray(root) ? root : root ? [root] : [];
  const go = (n: Node, top: boolean): void => {
    if (!top && !intoFunctions && FUNCTIONS.has(n.type)) return;
    fn(n);
    forEachChild(n, (c) => go(c, false));
  };
  for (const r of roots) go(r, true);
}

interface Call {
  chain: string;
  node: Node;
}

function callsIn(root: Node | Node[] | null | undefined, src: string): Call[] {
  const out: Call[] = [];
  visit(
    root,
    (n) => {
      if (n.type === "CallExpression" || n.type === "OptionalCallExpression") out.push({ chain: chainOf(n.callee, src), node: n });
      else if (n.type === "NewExpression") out.push({ chain: `new ${chainOf(n.callee, src)}`, node: n });
      else if (n.type === "TaggedTemplateExpression") out.push({ chain: chainOf(n.tag, src), node: n });
      else if (n.type === "ImportExpression") out.push({ chain: "import", node: n });
    },
    true,
  );
  return out;
}

/** Cleanup calls: failing to release or remove something rarely matters to the caller. */
const CLEANUP = /(?:^|\.)(?:unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|removeFile|removeDir|close|destroy|dispose|disconnect|kill|quit|cleanup|cleanUp|release|abort|cancel)$/;

/** Reads: when one fails and the code carries on with a default, the data was usually optional. */
/** Calls that often check input. The name alone does not make a failure expected, so this only lowers the priority. */
const VALIDATION = /(?:^|\.)(?:safeParse\w*|parse\w*|validate\w*|verify\w*|assert\w*|check\w*|coerce|decode|cast)$/i;
const READ = /(?:^|\.)(?:get|mget|hget|read\w*|fetch\w*|load\w*|find\w*|list\w*|count|exists|has|query|select|lookup|resolve\w*|peek|ping|xrange|lrange|stat\w*|head)$/;

/** Writing the failure to a log, under a name of the app's own (`captureWebhookLog`). */
const LOG_WRITE = /(?:^|\.)(?:capture|record)[A-Za-z]*Log$/;
/** Probes that check whether input can be read at all. */
const PARSE_PROBE = /^(?:JSON\.parse|decodeURI|decodeURIComponent|atob|new URL|new RegExp)$/;

/** `new Response()` or `new Response("...")`: a stand-in answer with no status of its own (so it is a 200). */
function isPlainResponse(node: Node | null | undefined): boolean {
  const n = node ? unwrapTs(node) : null;
  return (
    n?.type === "NewExpression" &&
    n.callee?.type === "Identifier" &&
    n.callee.name === "Response" &&
    n.arguments.length <= 1 &&
    (n.arguments.length === 0 || isLiteralDefault(n.arguments[0]))
  );
}

const isProbe = (chain: string): boolean => PROBE.some((re) => re.test(chain));
const isLog = (chain: string): boolean => LOG.test(chain);
const isTracker = (chain: string): boolean => TRACKER.test(chain);
const isUserMessage = (chain: string): boolean => USER_MESSAGE.test(chain);

function dependencyOf(chain: string): FailureDependency | null {
  for (const kind of DEPENDENCY_ORDER) {
    const re = DEPENDENCIES.find(([k]) => k === kind)![1];
    if (re.test(chain)) return kind;
  }
  return null;
}

interface Guard {
  dependency: FailureDependency;
  guarded: string | null;
  probes: number;
  others: number;
}

/** What a block of code talks to: the strongest dependency among its calls, else probes, else unknown calls. */
function guardOf(root: Node | Node[] | null | undefined, src: string): Guard {
  let best: { kind: FailureDependency; chain: string } | null = null;
  let probes = 0;
  let others = 0;
  let firstOther: string | null = null;
  let firstProbe: string | null = null;
  for (const { chain } of callsIn(root, src)) {
    if (isProbe(chain)) {
      probes++;
      firstProbe ??= chain;
      continue;
    }
    const name = chain.replace(/\(\)/g, "");
    if (TRIVIAL.test(name) && !dependencyOf(name)) continue;
    if (isLog(name)) continue;
    const dep = dependencyOf(name);
    if (dep) {
      if (!best || DEPENDENCY_ORDER.indexOf(dep) < DEPENDENCY_ORDER.indexOf(best.kind)) best = { kind: dep, chain: name };
    } else {
      others++;
      firstOther ??= name;
    }
  }
  const cut = (s: string | null) => (s && s.length > 60 ? `${s.slice(0, 57)}...` : s);
  if (best) return { dependency: best.kind, guarded: cut(best.chain), probes, others };
  if (others > 0) return { dependency: "unknown", guarded: cut(firstOther), probes, others };
  if (probes > 0) return { dependency: "probe", guarded: cut(firstProbe), probes, others };
  let awaited = false;
  visit(root, (n) => {
    if (n.type === "AwaitExpression") awaited = true;
  }, true);
  return { dependency: awaited ? "unknown" : "none", guarded: null, probes, others };
}

// ---------------------------------------------------------------- handlers

type Handling = "rethrows" | "empty" | "default-value" | "log-only" | "handled";

/** The text of a plain message a handler hands back (`return "Error adding item"`, `{ error: "..." }`), or null. */
function returnedMessage(arg: Node | null | undefined): string | null {
  if (!arg) return null;
  const n = unwrapTs(arg);
  if (n.type === "StringLiteral") return n.value.trim() ? n.value : null;
  if (n.type === "TemplateLiteral") {
    const text = n.quasis.map((q: Node) => q.value.cooked ?? "").join("");
    return text.trim() ? text : null;
  }
  if (n.type === "ObjectExpression") {
    for (const prop of n.properties as Node[]) {
      const key = prop.type === "ObjectProperty" && prop.key?.type === "Identifier" ? (prop.key.name as string) : null;
      if (key && /^(?:error|message|errorMessage|err)$/i.test(key)) {
        const m = returnedMessage(prop.value);
        if (m) return m;
      }
    }
  }
  return null;
}

function blockHandling(stmts: Node[], src: string): { handling: Handling; logs: boolean; userMessage: boolean; wraps: boolean; reports: boolean; returnsMessage: string | null } {
  let returnsMessage: string | null = null;
  let logs = false;
  let userMessage = false;
  let tracker = false;
  let throws = false;
  let wraps = false;
  visit(stmts, (n) => {
    if (n.type === "ReturnStatement" && returnsMessage === null) returnsMessage = returnedMessage(n.argument);
    if (n.type === "ThrowStatement") {
      throws = true;
      if (n.argument && unwrapTs(n.argument).type !== "Identifier") wraps = true;
    }
    if (n.type === "CallExpression" || n.type === "OptionalCallExpression") {
      const c = chainOf(n.callee, src);
      if (isLog(c) || LOG_WRITE.test(c)) logs = true;
      if (isTracker(c)) tracker = true;
      if (isUserMessage(c)) userMessage = true;
    }
  });
  if (throws) return { handling: "rethrows", logs, userMessage, wraps, reports: tracker, returnsMessage };
  if (tracker) return { handling: "handled", logs, userMessage, wraps, reports: true, returnsMessage };
  if (stmts.length === 0) return { handling: "empty", logs, userMessage, wraps, reports: false, returnsMessage };
  let onlyLogsAndDefaults = true;
  const isCall = (n: Node) => n.type === "CallExpression" || n.type === "OptionalCallExpression";
  /** A call that only records the failure, also when handed to `waitUntil` to finish after the response. */
  const logsOnly = (n: Node): boolean => {
    if (!isCall(n)) return false;
    const c = chainOf(n.callee, src);
    if (isLog(c) || LOG_WRITE.test(c)) return true;
    return c === "waitUntil" && n.arguments.length === 1 && logsOnly(unwrapTs(n.arguments[0]));
  };
  /** Stand-in responses held in a `const`, to recognize `return response`. */
  const fallbacks = new Set<string>();
  for (const s of stmts) {
    if (s.type === "VariableDeclaration" && (s.declarations as Node[]).every((d) => d.id?.type === "Identifier" && isPlainResponse(d.init))) {
      for (const d of s.declarations as Node[]) fallbacks.add(d.id.name);
      continue;
    }
    const ok =
      (s.type === "ReturnStatement" &&
        (isLiteralDefault(s.argument) || isPlainResponse(s.argument) || (s.argument?.type === "Identifier" && fallbacks.has(s.argument.name)))) ||
      s.type === "ContinueStatement" ||
      s.type === "BreakStatement" ||
      s.type === "EmptyStatement" ||
      (s.type === "ExpressionStatement" &&
        (logsOnly(s.expression) ||
          (s.expression.type === "AssignmentExpression" && s.expression.left.type === "Identifier" && isLiteralDefault(s.expression.right))));
    if (!ok) onlyLogsAndDefaults = false;
  }
  if (!onlyLogsAndDefaults) return { handling: "handled", logs, userMessage, wraps, reports: false, returnsMessage };
  return { handling: logs ? "log-only" : "default-value", logs, userMessage, wraps, reports: false, returnsMessage };
}

const isFunctionNode = (n: Node | undefined): boolean => !!n && FUNCTIONS.has(n.type);

// ---------------------------------------------------------------- 5xx detection

const STATUS_NAMES = /^(?:INTERNAL_SERVER_ERROR|BAD_GATEWAY|SERVICE_UNAVAILABLE|GATEWAY_TIMEOUT|NOT_IMPLEMENTED)$/;

function statusValue(node: Node | undefined): number | null {
  if (!node) return null;
  const n = unwrapTs(node);
  if (n.type === "NumericLiteral") return n.value;
  if ((n.type === "MemberExpression" || n.type === "OptionalMemberExpression") && !n.computed && STATUS_NAMES.test(n.property?.name ?? "")) return 500;
  return null;
}

const is5xx = (v: number | null): v is number => v !== null && v >= 500 && v <= 599;

/** The 5xx status a node sets on a server response, or null. */
function serverStatus(n: Node, src: string): number | null {
  if (n.type === "CallExpression" || n.type === "OptionalCallExpression") {
    const c = n.callee;
    if (c.type !== "MemberExpression" && c.type !== "OptionalMemberExpression") return null;
    const name = c.property?.name as string | undefined;
    const chain = chainOf(c, src);
    if ((name === "status" || name === "code" || name === "sendStatus") && is5xx(statusValue(n.arguments[0]))) return statusValue(n.arguments[0]);
    if (name === "throw" && /^(?:ctx|context)\./.test(chain) && is5xx(statusValue(n.arguments[0]))) return statusValue(n.arguments[0]);
    if (name && /^(?:json|text|body|send|html|newResponse|redirect)$/.test(name) && n.arguments[1]) {
      const second = unwrapTs(n.arguments[1]);
      const direct = statusValue(second);
      if (is5xx(direct)) return direct;
      if (second.type === "ObjectExpression") return responseInitStatus(second);
    }
    if (/^(?:NextResponse|Response)\.json$/.test(chain) && n.arguments[1]) {
      const init = unwrapTs(n.arguments[1]);
      if (init.type === "ObjectExpression") return responseInitStatus(init);
    }
  }
  if (n.type === "NewExpression" && /^(?:Next)?Response$/.test(chainOf(n.callee, src)) && n.arguments[1]) {
    const init = unwrapTs(n.arguments[1]);
    if (init.type === "ObjectExpression") return responseInitStatus(init);
  }
  if (n.type === "AssignmentExpression" && n.left.type === "MemberExpression" && /^(?:status|statusCode)$/.test(n.left.property?.name ?? "")) {
    const v = statusValue(n.right);
    if (is5xx(v)) return v;
  }
  return null;
}

function responseInitStatus(obj: Node): number | null {
  for (const p of obj.properties as Node[]) {
    if ((p.type === "ObjectProperty" || p.type === "Property") && !p.computed && (p.key?.name === "status" || p.key?.value === "status")) {
      const v = statusValue(p.value);
      if (is5xx(v)) return v;
    }
  }
  return null;
}

// ---------------------------------------------------------------- scan

interface Comment {
  value: string;
  start: number;
  end: number;
  startLine: number;
  endLine: number;
}

export interface RawComment {
  value: string;
  start: number;
  end: number;
  loc: { start: { line: number }; end: { line: number } };
}

export type FailureCounts = Omit<
  FailureSummary,
  "filesAnalyzed" | "failureCandidates" | "secondaryCandidates" | "expectedOutcomes" | "byPattern" | "byConfidence"
>;

export interface FailureFileResult {
  sites: FailureSite[];
  counts: FailureCounts;
}

export interface FailureCollector {
  record: (result: FailureFileResult) => void;
  recordProblem: (file: string, message: string) => void;
  finalize: () => FailureReport;
}

/** True for shipped JavaScript/TypeScript files analyzed for failure candidates. */
export function isFailureFile(file: string): boolean {
  return !NON_SHIPPED.test(file) && languageOf(file) === null;
}

export function createFailureCollector(): FailureCollector {
  const sites: FailureSite[] = [];
  const problems: { file: string; message: string }[] = [];
  const summary: FailureSummary = {
    filesAnalyzed: 0,
    catchBlocks: 0,
    handledCatches: 0,
    throwingHttpChecks: 0,
    ignored: 0,
    secondaryCandidates: 0,
    failureCandidates: 0,
    expectedOutcomes: 0,
    byPattern: {
      "catch-block": { candidates: 0, expected: 0 },
      "failed-http-request": { candidates: 0, expected: 0 },
      "server-5xx-response": { candidates: 0, expected: 0 },
    },
    byConfidence: { high: 0, medium: 0, low: 0 },
  };
  return {
    record(r) {
      summary.filesAnalyzed++;
      summary.catchBlocks += r.counts.catchBlocks;
      summary.handledCatches += r.counts.handledCatches;
      summary.throwingHttpChecks += r.counts.throwingHttpChecks;
      summary.ignored += r.counts.ignored;
      sites.push(...r.sites);
    },
    recordProblem(file, message) {
      problems.push({ file, message });
    },
    finalize() {
      sites.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column));
      for (const s of sites) {
        const bucket = summary.byPattern[s.pattern];
        if (s.classification === "failure-candidate") {
          summary.failureCandidates++;
          if (s.priority === "secondary") summary.secondaryCandidates++;
          bucket.candidates++;
          summary.byConfidence[s.confidence]++;
        } else {
          summary.expectedOutcomes++;
          bucket.expected++;
        }
      }
      return { summary, sites, problems };
    },
  };
}

export function scanFailureSource(file: string, source: string): FailureFileResult {
  const ast = parseAst(file, source);
  return scanFailureAst(file, source, ast.program, ast.comments ?? []);
}

export function scanFailureAst(file: string, source: string, program: Node, rawComments: RawComment[] = []): FailureFileResult {
  // Consecutive `//` lines are one comment: a sentence can run across them.
  // `callsign-ignore` is read from each raw comment before merging: a comment on the line above it must
  // not push the directive onto the second line of a merged comment and hide it.
  const comments: Comment[] = [];
  const ignoreLines = new Set<number>();
  const mergedIgnore = new Set<Comment>();
  for (const c of rawComments) {
    const next: Comment = { value: c.value, start: c.start, end: c.end, startLine: c.loc.start.line, endLine: c.loc.end.line };
    const ignores = /^\s*\*?\s*callsign-ignore\b/.test(c.value);
    if (ignores) ignoreLines.add(next.endLine);
    const prev = comments[comments.length - 1];
    if (prev && next.startLine === prev.endLine + 1 && source.slice(prev.start, prev.start + 2) === "//" && source.slice(next.start, next.start + 2) === "//") {
      prev.value += `\n${next.value}`;
      prev.end = next.end;
      prev.endLine = next.endLine;
      if (ignores) mergedIgnore.add(prev);
    } else {
      comments.push(next);
      if (ignores) mergedIgnore.add(next);
    }
  }
  // A directive that explains itself over several `//` lines covers the code after the last of them.
  for (const c of mergedIgnore) ignoreLines.add(c.endLine);

  const sites: FailureSite[] = [];
  /** Try blocks of reported catch sites, and where each site starts: an ok-check inside one is the same failure. */
  const tryBlocks: { site: FailureSite; start: number; end: number; fn: Node | undefined }[] = [];
  const startOf = new Map<FailureSite, { start: number; fn: Node | undefined }>();
  const counts = { catchBlocks: 0, handledCatches: 0, throwingHttpChecks: 0, ignored: 0 };
  const seen = new Set<number>();

  /** Author comments that document intent, near a site: inside `range`, or just above `above` or the enclosing function. */
  const firstCode = program.body.find((n: Node) => n.type !== "ImportDeclaration");
  const intentComments = comments.filter(c => INTENT.test(c.value) || DOCUMENTED_NULL.test(c.value));
  const intentNear = (range: Node, above: Node, fn: Node | undefined, symbol: string | null): string | null => {
    const lines = [above.loc.start.line, fn?.loc.start.line].filter((l): l is number => typeof l === "number");
    const base = symbol ? symbol.split(".").pop()! : null;
    const mentions = base ? new RegExp(`\\b${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`) : null;
    for (const c of intentComments) {
      const inside = c.start >= range.start && c.end <= range.end;
      const adjacent = lines.some((l) => c.endLine >= l - 2 && c.endLine < l);
      // A comment at the top of the file counts only when it names this function: it is documentation
      // of what the function does on failure, not a blanket exemption for the module.
      const header = !!firstCode && c.end <= firstCode.start && !!mentions && mentions.test(c.value) && DOCUMENTED_NULL.test(c.value);
      if (inside || adjacent || header) return c.value.trim().replace(/\s+/g, " ").slice(0, 80);
    }
    return null;
  };

  /** A server action: marked `"use server"` itself or by its file. The caller of one renders what it returns. */
  const fileUseServer = ((program.directives ?? []) as Node[]).some((d) => d.value?.value === "use server");
  const serverAction = (fn: Node | undefined): boolean => fileUseServer || (!!fn && ((fn.body?.directives ?? []) as Node[]).some((d) => d.value?.value === "use server"));

  const enclosingFn = (ancestors: Node[]): Node | undefined => [...ancestors].reverse().find(isFunctionNode);

  const add = (node: Node, ancestors: Node[], s: Omit<FailureSite, "file" | "line" | "column" | "symbol">, above?: Node): FailureSite | null => {
    if (seen.has(node.start)) return null;
    seen.add(node.start);
    const line = node.loc.start.line;
    if (ignoreLines.has(line - 1) || ignoreLines.has(line) || (!!above && ignoreLines.has(above.loc.start.line - 1))) {
      counts.ignored++;
      return null;
    }
    const site: FailureSite = { file, line, column: node.loc.start.column + 1, symbol: enclosingSymbol(ancestors), ...s };
    sites.push(site);
    startOf.set(site, { start: node.start, fn: enclosingFn(ancestors) });
    return site;
  };

  /** Predicate-style functions (`isX`, `hasX`, `supportsX`) answer a question; false is an answer. */
  const predicateName = (symbol: string | null) => !!symbol && /(?:^|\.)(?:is|has|can|should|supports?|try|detect|probe|check|safe|maybe)[A-Z_]/.test(symbol);

  /**
   * Whether a block calls something other than a probe for more than building a value. A call inside
   * an object or array literal fills in data; any other may do work whose failure matters.
   */
  const actsBeyondBuilding = (root: Node | Node[] | null): boolean => {
    let acts = false;
    const go = (n: Node, building: boolean): void => {
      if (n.type === "CallExpression" || n.type === "OptionalCallExpression" || n.type === "NewExpression") {
        const chain = `${n.type === "NewExpression" ? "new " : ""}${chainOf(n.callee, source)}`;
        const name = chain.replace(/\(\)/g, "");
        if (!building && !isProbe(chain) && !isLog(name) && !(TRIVIAL.test(name) && !dependencyOf(name))) acts = true;
      }
      forEachChild(n, (c) => go(c, building || n.type === "ObjectExpression" || n.type === "ArrayExpression"));
    };
    for (const n of Array.isArray(root) ? root : root ? [root] : []) go(n, false);
    return acts;
  };

  /** A synchronous parse whose failure just drops the value (`new URL(x)` ... `return null`). */
  const parsesInput = (root: Node | Node[] | null, handler: Node[]): boolean => {
    let awaits = false;
    visit(root, (n) => {
      if (n.type === "AwaitExpression") awaits = true;
    }, true);
    if (awaits || !callsIn(root, source).some((c) => PARSE_PROBE.test(c.chain)) || actsBeyondBuilding(root)) return false;
    return handler.some((s) => s.type === "ContinueStatement" || (s.type === "ReturnStatement" && isLiteralDefault(s.argument)));
  };

  const classifyCatch = (handlerBody: Node[], guardRoot: Node | Node[] | null, siteNode: Node, rangeNode: Node, aboveNode: Node, ancestors: Node[]): void => {
    counts.catchBlocks++;
    const addCatch = (s: Omit<FailureSite, "file" | "line" | "column" | "symbol">): FailureSite | null => add(siteNode, ancestors, s, aboveNode);
    const h = blockHandling(handlerBody, source);
    const guard = guardOf(guardRoot, source);
    // A handler that returns a message is only evidence, not proof, that a person sees the failure. It is
    // promoted to a reportable failure when something corroborates it: a server action ("use server"),
    // whose return value the caller renders. A validation-looking call does not make it expected (the name
    // proves nothing), but it lowers the priority, because the message may be the answer to bad input.
    if (h.returnsMessage && h.handling !== "rethrows" && guard.dependency !== "probe" && guard.dependency !== "none" && serverAction(enclosingFn(ancestors))) {
      const validation = !!guard.guarded && VALIDATION.test(guard.guarded);
      const symbol = enclosingSymbol(ancestors);
      const intent = intentNear(rangeNode, aboveNode, enclosingFn(ancestors), symbol);
      const quoted = h.returnsMessage.length > 60 ? `${h.returnsMessage.slice(0, 57)}...` : h.returnsMessage;
      if (!(h.handling === "default-value" || h.handling === "log-only")) counts.handledCatches++;
      addCatch({
        pattern: "catch-block",
        handling: h.handling === "default-value" || h.handling === "log-only" ? h.handling : "surfaced",
        classification: intent ? "expected-outcome" : "failure-candidate",
        priority: intent || validation ? "secondary" : "primary",
        confidence: intent ? "medium" : validation || guard.dependency === "unknown" ? "low" : "medium",
        dependency: guard.dependency,
        guarded: guard.guarded,
        reasons: intent
          ? ["the author documents this as intentional"]
          : [
              `returns the message "${quoted}" from a server action around ${guard.guarded ?? "a call"}: the caller probably shows it to a person (not verified)`,
              ...(validation ? [`${guard.guarded} may be input validation; if so this message is an expected outcome, not a failure`] : []),
            ],
        evidence: intent ? ["author-comment"] : h.logs ? ["returns-message", "logs-error"] : ["returns-message"],
      });
      return;
    }
    if (h.handling === "rethrows" || h.handling === "handled") {
      counts.handledCatches++;
      // Surfaced, not swallowed: a secondary failure site when it wraps and rethrows, shows the user an error
      // or reports to a tracker around a recognized dependency. A bare `throw err` adds nothing.
      const surfaced = h.wraps || h.reports || h.userMessage;
      const recognized = guard.dependency !== "probe" && guard.dependency !== "none" && guard.dependency !== "unknown";
      if (surfaced && recognized) {
        const how = h.wraps ? "wraps the failure and throws" : h.reports ? "reports the failure to an error tracker" : "shows the user an error";
        addCatch({
          pattern: "catch-block",
          handling: "surfaced",
          classification: "failure-candidate",
          priority: "secondary",
          confidence: "low",
          dependency: guard.dependency,
          guarded: guard.guarded,
          reasons: [`${how} around ${guard.guarded} (${guard.dependency}): surfaced, not swallowed`],
          evidence: h.logs ? ["logs-error"] : [],
        });
      }
      return;
    }
    const fn = enclosingFn(ancestors);
    const symbol = enclosingSymbol(ancestors);
    const reasons: string[] = [];
    const evidence: FailureEvidence[] = [];
    if (h.logs) evidence.push("logs-error");
    const intent = intentNear(rangeNode, aboveNode, fn, symbol);
    let classification: FailureClassification = "failure-candidate";
    let confidence: FailureConfidence = "low";
    let priority: FailurePriority = "primary";
    const handlingText = h.handling === "empty" ? "ignores the failure" : h.handling === "default-value" ? "continues with a default value" : "only logs the failure";

    if (guard.dependency === "probe") {
      classification = "expected-outcome";
      confidence = guard.probes === 1 ? "high" : "medium";
      reasons.push(`guards ${guard.guarded ?? "a parse or feature check"} (an input or capability probe); failing is the normal "no" answer`);
    } else if (guard.dependency === "none") {
      classification = "expected-outcome";
      confidence = "medium";
      reasons.push("guards no external call, only property access or arithmetic");
    } else if (guard.dependency === "unknown" && h.handling !== "empty" && parsesInput(guardRoot, handlerBody)) {
      classification = "expected-outcome";
      confidence = "low";
      reasons.push("parses input and skips the value that does not parse, with nothing to wait for");
    } else if (guard.dependency === "unknown") {
      if (h.handling === "log-only") {
        confidence = "medium";
        reasons.push(`only logs the failure of ${guard.guarded ?? "a call"} and continues`);
      } else {
        classification = "expected-outcome";
        confidence = "low";
        reasons.push(`${handlingText} around ${guard.guarded ?? "a call"}, which is not a recognized external dependency (often a local parse or computation)`);
      }
    } else {
      reasons.push(`${handlingText} around ${guard.guarded} (${guard.dependency})`);
      confidence = guard.dependency === "filesystem" || guard.dependency === "cache" ? "medium" : h.handling === "log-only" ? "medium" : "high";
      if (h.handling === "log-only") reasons.push("already visible in logs");
    }
    if (classification === "failure-candidate" && intent) {
      classification = "expected-outcome";
      confidence = "medium";
      reasons.push("the author documents this as intentional");
      evidence.push("author-comment");
    }
    if (classification === "failure-candidate" && guard.guarded && READ.test(guard.guarded) && (h.handling === "default-value" || h.handling === "empty")) {
      classification = "expected-outcome";
      confidence = "low";
      reasons.push("a failed read answered with a default: the data is usually optional");
    }
    if (classification === "failure-candidate" && guard.guarded && CLEANUP.test(guard.guarded)) {
      classification = "expected-outcome";
      confidence = "medium";
      reasons.push("a cleanup call: failing to release or remove something rarely matters to the caller");
    }
    if (classification === "failure-candidate" && predicateName(symbol) && h.handling === "default-value") {
      classification = "expected-outcome";
      confidence = "medium";
      reasons.push(`${symbol} is a predicate: returning a default is its answer`);
    }
    if (classification === "expected-outcome") priority = "secondary";
    const added = addCatch({ pattern: "catch-block", handling: h.handling, classification, priority, confidence, dependency: guard.dependency, guarded: guard.guarded, reasons, evidence });
    const guardNode = Array.isArray(guardRoot) ? null : guardRoot;
    if (added && guardNode && guardNode.type === "BlockStatement") tryBlocks.push({ site: added, start: guardNode.start, end: guardNode.end, fn });
  };

  /** Failure branch of an ok-check; null when `test` is not one. */
  const okCheck = (test: Node): { subject: string; failureWhen: boolean } | null => {
    const t = unwrapTs(test);
    const okOf = (m: Node): string | null => {
      const n = unwrapTs(m);
      if ((n.type === "MemberExpression" || n.type === "OptionalMemberExpression") && !n.computed && n.property?.name === "ok") return chainOf(n.object, source);
      return null;
    };
    const httpLike = (subject: string | null): string | null => (subject && /(?:^|\.)(?:res|resp|response|r|\w*Res|\w*Response|\w*Resp)$/i.test(subject) ? subject : null);
    if (t.type === "UnaryExpression" && t.operator === "!") {
      const s = httpLike(okOf(t.argument));
      if (s) return { subject: s, failureWhen: true };
    }
    const direct = httpLike(okOf(t));
    if (direct) return { subject: direct, failureWhen: false };
    if (t.type === "BinaryExpression" && /^(?:===|==)$/.test(t.operator)) {
      const [a, b] = [unwrapTs(t.left), unwrapTs(t.right)];
      const s = httpLike(okOf(a) ?? okOf(b));
      const lit = a.type === "BooleanLiteral" ? a : b.type === "BooleanLiteral" ? b : null;
      if (s && lit) return { subject: s, failureWhen: lit.value === false };
    }
    if (t.type === "LogicalExpression" && t.operator === "||") return okCheck(t.left) ?? okCheck(t.right);
    return null;
  };

  const hasServerResponse = (root: Node | Node[]): boolean => {
    let found = false;
    visit(root, (n) => {
      if (serverStatus(n, source) !== null) found = true;
    }, true);
    return found;
  };

  const classifyNotOk = (branch: Node, subject: string, siteNode: Node, ancestors: Node[]): void => {
    const stmts = branch.type === "BlockStatement" ? (branch.body as Node[]) : [branch];
    let throws = false;
    let returnsFailureObject = false;
    let returnsOther = false;
    let falls = true;
        visit(stmts, (n) => {
      if (n.type === "ThrowStatement") throws = true;
      if (n.type === "ReturnStatement") {
        falls = false;
        const a = n.argument ? unwrapTs(n.argument) : null;
        if (a && !isLiteralDefault(a)) {
          if (a.type === "ObjectExpression" && failureObject(a)) returnsFailureObject = true;
          else returnsOther = true;
        }
      }
      if (n.type === "ContinueStatement" || n.type === "BreakStatement") falls = false;
    });
    if (throws) {
      counts.throwingHttpChecks++;
      return;
    }
    if (hasServerResponse(stmts)) return; // the 5xx response is the failure site
    const bh = blockHandling(stmts.filter((s) => s.type !== "ReturnStatement" || isLiteralDefault(s.argument)), source);
    // The failure is surfaced to the user or the caller: it is handled, not swallowed. (UI states and
    // failure results are context for later work, not failure sites on their own.)
    if (bh.userMessage || returnsFailureObject || returnsOther) return;
    const fn = enclosingFn(ancestors);
    const evidence: FailureEvidence[] = [];
    if (bh.logs) evidence.push("logs-error");
    const reasons: string[] = [];
    let classification: FailureClassification = "failure-candidate";
    let confidence: FailureConfidence = "high";
    let handling: FailureHandling = "not-ok-branch";

    const passesThrough =
      falls &&
      !!fn &&
      (() => {
        let returned = false;
        visit(fn.body, (n) => {
          if (n.type === "ReturnStatement" && n.argument && chainOf(n.argument, source) === subject) returned = true;
        });
        return returned;
      })();
    const intent = intentNear(branch, siteNode, fn, enclosingSymbol(ancestors));

    if (passesThrough) {
      classification = "expected-outcome";
      confidence = "medium";
      reasons.push(`logs the failed response and returns ${subject} to the caller, which decides what a failure means`);
    } else if (intent) {
      classification = "expected-outcome";
      confidence = "medium";
      reasons.push("the author documents this fallback as intentional");
      evidence.push("author-comment");
    } else if (falls && bh.handling === "log-only") {
      confidence = "low";
      reasons.push(`${subject} came back not ok; the code logs it and continues as if it had succeeded`);
    } else if (bh.handling === "default-value" || bh.handling === "empty") {
      reasons.push(`${subject} came back not ok; the code continues with a default value`);
      handling = "not-ok-branch";
    } else {
      confidence = "medium";
      reasons.push(`${subject} came back not ok and is handled without throwing`);
    }
    // Experimental: not-ok candidates were not real failures in 0 of 3 hold-out samples, so they never rank above low.
    if (classification === "failure-candidate") confidence = "low";
    add(siteNode, ancestors, { pattern: "failed-http-request", handling, classification, priority: classification === "failure-candidate" ? "primary" : "secondary", confidence, dependency: "network", guarded: subject, reasons, evidence });
  };

  const failureObject = (o: Node): boolean => {
    const props = (o.properties as Node[]).filter((p) => p.type === "ObjectProperty" && !p.computed);
    const get = (name: string) => props.find((p) => (p.key?.name ?? p.key?.value) === name);
    const ok = get("success") ?? get("ok");
    if (ok && unwrapTs(ok.value).type === "BooleanLiteral" && unwrapTs(ok.value).value === false) return true;
    const err = get("error");
    if (err && !err.shorthand && unwrapTs(err.value).type !== "NullLiteral") return true;
    const status = get("status");
    if (status && unwrapTs(status.value).type === "StringLiteral" && /^(?:error|failed|failure)$/i.test(unwrapTs(status.value).value)) return true;
    return false;
  };

  /** Is this function a central error handler: it responds to an error that was raised somewhere else? */
  const isErrorHandler = (ancestors: Node[]): boolean => {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const n = ancestors[i]!;
      if (n.type === "ClassDeclaration" || n.type === "ClassExpression") {
        if ((n.decorators ?? []).some((d: Node) => /Catch\b/.test(source.slice(d.start, d.end)))) return true;
        if (/(?:ErrorHandler|ExceptionFilter|ErrorInterceptor)$/.test(n.id?.name ?? "")) return true;
      }
      if (isFunctionNode(n)) {
        const params = (n.params as Node[]).map((p) => (p.type === "Identifier" ? p.name : ""));
        if (params.length >= 3 && /^(?:err|error|e)$/.test(params[0]!) && /^(?:req|request)$/.test(params[1]!)) return true;
        if (params.length >= 2 && /^(?:err|error)$/.test(params[0]!) && /^(?:c|ctx|context|reply|res)$/.test(params[1]!)) return true;
        const parent = ancestors[i - 1];
        if (parent && (parent.type === "CallExpression" || parent.type === "OptionalCallExpression") && /(?:^|\.)(?:onError|setErrorHandler|errorHandler|setNotFoundHandler)$/.test(chainOf(parent.callee, source))) return true;
        const name = n.id?.name ?? (parent?.type === "VariableDeclarator" ? parent.id?.name : parent?.type === "ClassMethod" ? parent.key?.name : n.key?.name);
        if (/^(?:errorHandler|onError|handleError|handleException|exceptionHandler|catch)$/i.test(name ?? "")) return true;
      }
    }
    return false;
  };

  const classify5xx = (node: Node, status: number, ancestors: Node[]): void => {
    const fn = enclosingFn(ancestors);
    const symbol = enclosingSymbol(ancestors);
    const reasons: string[] = [`responds with status ${status}`];
    const evidence: FailureEvidence[] = [];
    let classification: FailureClassification = "failure-candidate";
    let confidence: FailureConfidence = "high";
    let guard: Guard | null = null;

    // The nearest enclosing catch block says what failed.
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const a = ancestors[i]!;
      if (a.type === "CatchClause") {
        const t = ancestors[i - 1];
        if (t?.type === "TryStatement") guard = guardOf(t.block, source);
        const bh = blockHandling(a.body.body, source);
        if (bh.logs) evidence.push("logs-error");
        let logsInside = false;
        visit(a.body, (n) => {
          if ((n.type === "CallExpression" || n.type === "OptionalCallExpression") && isLog(chainOf(n.callee, source))) logsInside = true;
        });
        if (logsInside && !evidence.includes("logs-error")) evidence.push("logs-error");
        break;
      }
    }
    if (guard && guard.dependency !== "none" && guard.dependency !== "probe") reasons.push(`after a failure around ${guard.guarded} (${guard.dependency})`);
    if (isErrorHandler(ancestors)) {
      classification = "expected-outcome";
      confidence = "medium";
      reasons.push("a central error handler responding to an error that was raised elsewhere; that raise site is where the identity belongs");
    } else if (/(?:health|readiness|liveness)/i.test(file) || /(?:health|readiness|liveness)/i.test(symbol ?? "") || (fn && /health|readiness|liveness/i.test(source.slice(fn.start, fn.end)))) {
      classification = "expected-outcome";
      confidence = "medium";
      reasons.push("a health or readiness endpoint reporting unhealthy by design");
    }
    add(node, ancestors, {
      pattern: "server-5xx-response",
      priority: classification === "failure-candidate" ? "primary" : "secondary",
      handling: "5xx-response",
      classification,
      confidence,
      dependency: guard?.dependency ?? "none",
      guarded: guard?.guarded ?? null,
      reasons,
      evidence,
    });
  };

  const rootNode = program;
  walk(rootNode, [], (n, ancestors) => {
    switch (n.type) {
      case "TryStatement":
        if (n.handler) {
          const body = n.handler.body as Node;
          classifyCatch(body.body as Node[], n.block as Node, n.handler as Node, n.handler as Node, n, [...ancestors, n]);
        }
        break;
      case "CallExpression":
      case "OptionalCallExpression": {
        const c = n.callee as Node;
        if ((c.type === "MemberExpression" || c.type === "OptionalMemberExpression") && c.property?.name === "catch" && n.arguments.length >= 1) {
          const arg = unwrapTs(n.arguments[0] as Node);
          let stmts: Node[] | null = null;
          if (isFunctionNode(arg)) {
            stmts =
              arg.body.type === "BlockStatement"
                ? (arg.body.body as Node[])
                : isLiteralDefault(arg.body)
                  ? [{ type: "ReturnStatement", argument: arg.body, start: arg.body.start, end: arg.body.end, loc: arg.body.loc } as Node]
                  : (arg.body.type === "CallExpression" || arg.body.type === "OptionalCallExpression") && isLog(chainOf(arg.body.callee, source))
                    ? [{ type: "ExpressionStatement", expression: arg.body, start: arg.body.start, end: arg.body.end, loc: arg.body.loc } as Node]
                    : [arg.body as Node];
          } else {
            const ref = chainOf(arg, source);
            if (/^(?:noop|ignore|_?noop|nop)$/i.test(ref) || (arg.type === "Identifier" && /^(?:noop|ignore)/i.test(ref))) stmts = [];
            else if (isLog(ref)) stmts = [{ type: "ExpressionStatement", expression: { type: "CallExpression", callee: arg, arguments: [], start: arg.start, end: arg.end, loc: arg.loc }, start: arg.start, end: arg.end, loc: arg.loc } as Node];
          }
          if (stmts) classifyCatch(stmts, c.object as Node, n, n, n, [...ancestors, n]);
          else {
            counts.catchBlocks++;
            counts.handledCatches++;
          }
        }
        break;
      }
      case "IfStatement": {
        const ok = okCheck(n.test as Node);
        if (ok) {
          const branch = ok.failureWhen ? (n.consequent as Node) : (n.alternate as Node | null);
          if (branch && branch.type !== "IfStatement") classifyNotOk(branch, ok.subject, n, [...ancestors, n]);
        }
        break;
      }
      case "ConditionalExpression": {
        const ok = okCheck(n.test as Node);
        if (ok) {
          const branch = ok.failureWhen ? (n.consequent as Node) : (n.alternate as Node);
          if (isLiteralDefault(branch)) {
            const fn = enclosingFn(ancestors);
            const intent = intentNear(n, n, fn, enclosingSymbol([...ancestors, n]));
            add(n, [...ancestors, n], {
              pattern: "failed-http-request",
              priority: intent ? "secondary" : "primary",
              handling: "not-ok-branch",
              classification: intent ? "expected-outcome" : "failure-candidate",
              confidence: intent ? "medium" : "low",
              dependency: "network",
              guarded: ok.subject,
              reasons: [`${ok.subject} not ok yields a default value instead of an error`, ...(intent ? ["the author documents this fallback as intentional"] : [])],
              evidence: intent ? ["author-comment"] : [],
            });
          }
        }
        break;
      }
    }
    const status = serverStatus(n, source);
    if (status !== null) classify5xx(n, status, ancestors);
  });

  // `if (!res.ok) return null` inside the try block of a swallowing catch is the same failure site: report it once.
  const merged = new Set<FailureSite>();
  for (const s of sites) {
    if (s.pattern !== "failed-http-request") continue;
    const at = startOf.get(s)!;
    const host = tryBlocks.find((t) => t.site !== s && at.start >= t.start && at.start < t.end && t.fn === at.fn);
    if (!host) continue;
    merged.add(s);
    host.site.reasons.push(`also checks ${s.guarded ?? "the response"} is ok and falls back to a default`);
    for (const e of s.evidence) if (!host.site.evidence.includes(e)) host.site.evidence.push(e);
  }
  return { sites: sites.filter((s) => !merged.has(s)), counts };
}

/** Scan a project for failure sites. Reads files only. */
export async function scanFailures(loaded: LoadedConfig): Promise<FailureReport> {
  // Failure candidates come from JavaScript's control flow; other languages use explicit marks.
  const files = (await discoverFiles(loaded)).filter(isFailureFile);
  const collector = createFailureCollector();
  for (const file of files) {
    let source: string;
    try {
      source = readFileSync(join(loaded.root, file), "utf8");
    } catch (err) {
      collector.recordProblem(file, `Unreadable file: ${(err as Error).message}`);
      continue;
    }
    try {
      collector.record(scanFailureSource(file, source));
    } catch (err) {
      collector.recordProblem(file, `Parse error: ${(err as Error).message}`);
    }
  }
  return collector.finalize();
}
