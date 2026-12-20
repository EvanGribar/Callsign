#!/usr/bin/env node
// Verifies that published benchmark docs match committed result files and workflow schedules:
//   1. docs/runtime.md vs benchmark/runtime/results/report.md
//   2. BENCHMARKS.md vs benchmark/runtime/results/windows-{1,2,3}.json
//   3. docs/failure-candidates.md vs benchmark/failures/results/results.json
//   4. benchmark/cli-scale/README.md vs benchmark/compat/README.md
//   5. benchmark/README.md vs .github/workflows/compat.yml
//
// Zero third-party dependencies; runs offline in < 1s. `--root <dir>` is for tests.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argRoot = process.argv.indexOf("--root");
const root = argRoot > 0 ? resolve(process.argv[argRoot + 1]) : resolve(import.meta.dirname, "..");

function readText(dir, rel, problems) {
  const full = join(dir, rel);
  if (!existsSync(full)) {
    problems.push(`${rel}: missing required file`);
    return null;
  }
  return readFileSync(full, "utf8").replace(/\r\n/g, "\n");
}

function readJson(dir, rel, problems) {
  const text = readText(dir, rel, problems);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    problems.push(`${rel}: invalid JSON (${err.message})`);
    return null;
  }
}

/** Extracts a markdown section starting at a heading line matching `heading` until the next heading of same/higher level. */
export function extractSection(text, heading) {
  const lines = text.split("\n");
  const levelMatch = /^(#+)\s+/.exec(heading.trim());
  const level = levelMatch ? levelMatch[1].length : 2;
  const startIdx = lines.findIndex(
    (line) => line.trim() === heading.trim() || line.trim().startsWith(`${heading.trim()}:`),
  );
  if (startIdx < 0) return null;
  const out = [lines[startIdx]];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const m = /^(#+)\s+/.exec(lines[i]);
    if (m && m[1].length <= level) break;
    out.push(lines[i]);
  }
  return out.join("\n");
}

/** Parses all pipe-delimited markdown tables in a markdown block. */
export function parseMarkdownTables(text) {
  const lines = text.split("\n");
  const tables = [];
  const splitRow = (line) => {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    return trimmed.split("|").map((c) => c.trim());
  };
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim().startsWith("|") && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())) {
      const headers = splitRow(lines[i]);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      tables.push({ headers, rows });
    } else {
      i++;
    }
  }
  return tables;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function parseNsValue(cell) {
  const m = /^([+-]?\d+(?:\.\d+)?)\s*ns$/.exec(cell.trim());
  return m ? Number(m[1]) : null;
}

function formatKb(bytes) {
  return (bytes / 1000).toFixed(1);
}

function formatInt(n) {
  return Number(n).toLocaleString("en-US");
}

function hasNumber(text, n) {
  const plain = String(n);
  const formatted = formatInt(n);
  return new RegExp(`(?<!\\d)(?:${formatted}|${plain})(?!\\d)`).test(text);
}

export function checkRuntimeDoc(dir) {
  const problems = [];
  const report = readText(dir, "benchmark/runtime/results/report.md", problems);
  const doc = readText(dir, "docs/runtime.md", problems);
  if (report === null || doc === null) return problems;

  const nodeVersion = /Node v(\d+\.\d+\.\d+)/.exec(report)?.[1];
  const runtimeVersion = /@callsign\/runtime (\d+\.\d+\.\d+)/.exec(report)?.[1];
  if (!nodeVersion || !runtimeVersion) {
    problems.push("benchmark/runtime/results/report.md: could not parse Node or @callsign/runtime version");
    return problems;
  }

  const perfSection = extractSection(doc, "## Performance");
  if (!perfSection) {
    problems.push("docs/runtime.md: missing '## Performance' section");
    return problems;
  }

  if (!perfSection.includes(nodeVersion)) {
    problems.push(
      `docs/runtime.md: Performance section must reference Node ${nodeVersion} (from benchmark/runtime/results/report.md)`,
    );
  }
  if (!perfSection.includes(runtimeVersion)) {
    problems.push(
      `docs/runtime.md: Performance section must reference @callsign/runtime ${runtimeVersion} (from benchmark/runtime/results/report.md)`,
    );
  }

  // Parse bundle sizes from report.md
  const bundleSection = extractSection(report, "## Bundle size");
  const bundleTables = bundleSection ? parseMarkdownTables(bundleSection) : [];
  const bundleGzipBytes = new Map();
  const stripTicks = (s) => s.replace(/^`|`$/g, "");
  for (const row of bundleTables[0]?.rows ?? []) {
    const bytesMatch = /^(\d+)\s*B$/.exec(row[2] ?? "");
    if (bytesMatch) bundleGzipBytes.set(stripTicks(row[0]), Number(bytesMatch[1]));
  }

  const coreBytes = bundleGzipBytes.get(". { identify, getErrorCode }");
  const expressBytes = bundleGzipBytes.get("/express { callsignErrorHandler }");
  const honoBytes = bundleGzipBytes.get("/hono { callsignErrorHandler }");
  const fastifyBytes = bundleGzipBytes.get("/fastify { callsignErrorHandler }");
  const nextBytes = bundleGzipBytes.get("/next { withCallsign }");

  if ([coreBytes, expressBytes, honoBytes, fastifyBytes, nextBytes].some((v) => v === undefined)) {
    problems.push("benchmark/runtime/results/report.md: missing expected bundle size rows");
    return problems;
  }

  const maxReportedBytes = Math.max(coreBytes, expressBytes, honoBytes, fastifyBytes, nextBytes);
  if (maxReportedBytes >= 2000 && /\bunder\s+2\s*KB\b/i.test(perfSection)) {
    problems.push(
      `docs/runtime.md: claims "under 2 KB" but report.md measures up to ${formatKb(maxReportedBytes)} KB (${maxReportedBytes} B)`,
    );
  }

  // Parse timings from report.md
  const speedSection = extractSection(report, "## Speed");
  const speedTables = speedSection ? parseMarkdownTables(speedSection) : [];
  const timePerOp = new Map();
  const pairedDiff = new Map();
  for (const table of speedTables) {
    if (table.headers[1] === "Time per operation") {
      for (const row of table.rows) timePerOp.set(row[0], row[1]);
    } else if (table.headers[1] === "Median paired difference") {
      for (const row of table.rows) pairedDiff.set(row[0], row[1]);
    }
  }

  const throwDiff = pairedDiff.get("Callsign: identify(new Error), throw, catch");
  const noThrowDiff = pairedDiff.get("Callsign: identify(new Error) (no throw)");
  const lookupCells = [
    timePerOp.get("getErrorCode (plain error)"),
    timePerOp.get("isIdentified (identified)"),
    timePerOp.get("getErrorCode (identified)"),
  ];
  const findDeep = timePerOp.get("findErrorCode (code 2 causes deep)");
  const incidentId = timePerOp.get("createIncidentId");
  const expressDiff = pairedDiff.get("Express: callsignErrorHandler");
  const honoDiff = pairedDiff.get("Hono: callsignErrorHandler");
  const fastifyDiff = pairedDiff.get("Fastify: callsignErrorHandler");
  const obsCells = [
    timePerOp.get("pinoLogFormatter"),
    timePerOp.get("errorAttributes"),
    timePerOp.get("sentryIntegration().processEvent"),
    timePerOp.get("recordSpanError (fake span)"),
  ];

  if (
    !throwDiff ||
    !noThrowDiff ||
    !findDeep ||
    !incidentId ||
    !expressDiff ||
    !honoDiff ||
    !fastifyDiff ||
    lookupCells.some((c) => !c) ||
    obsCells.some((c) => !c)
  ) {
    problems.push("benchmark/runtime/results/report.md: missing expected timing rows");
    return problems;
  }

  const docTables = parseMarkdownTables(perfSection);
  const timingTable = docTables.find((t) => t.headers[0] === "Operation" && t.headers[1] === "Cost");
  const sizeTable = docTables.find((t) => t.headers[0] === "Import" && t.headers[1] === "Gzipped");

  if (!timingTable) {
    problems.push("docs/runtime.md: missing Operation/Cost table in Performance section");
  } else {
    const findRow = (needle) => timingTable.rows.find((r) => r[0].includes(needle));
    const checkCost = (needle, expectedValues) => {
      const row = findRow(needle);
      if (!row) {
        problems.push(`docs/runtime.md: missing timing row matching "${needle}"`);
        return;
      }
      for (const expected of expectedValues) {
        if (!row[1].includes(expected)) {
          problems.push(
            `docs/runtime.md: timing row "${row[0]}" has "${row[1]}", expected to include "${expected}" (from report.md)`,
          );
        }
      }
    };

    const lookupNums = lookupCells.map(parseNsValue).filter((n) => n !== null);
    const lookupMin = String(Math.min(...lookupNums));
    const lookupMax = String(Math.max(...lookupNums));

    const obsNums = obsCells.map(parseNsValue).filter((n) => n !== null);
    const obsMin = String(Math.min(...obsNums));
    const obsMax = String(Math.max(...obsNums));

    const stripUs = (s) => s.replace(/\s*µs$/, "");
    checkCost("identify(new Error", [throwDiff, noThrowDiff]);
    checkCost("getErrorCode", [lookupMin, lookupMax]);
    checkCost("findErrorCode", [findDeep]);
    checkCost("createIncidentId", [incidentId]);
    checkCost("callsignErrorHandler", [stripUs(fastifyDiff), stripUs(expressDiff), honoDiff]);
    checkCost("Sentry, Pino, OpenTelemetry", [obsMin, obsMax]);
  }

  if (!sizeTable) {
    problems.push("docs/runtime.md: missing Import/Gzipped table in Performance section");
  } else {
    const findRow = (needle) => sizeTable.rows.find((r) => r[0].includes(needle));
    const handlerMinKb = formatKb(Math.min(expressBytes, honoBytes, fastifyBytes));
    const handlerMaxKb = formatKb(Math.max(expressBytes, honoBytes, fastifyBytes));
    const expectedCore = `${formatKb(coreBytes)} KB`;
    const expectedHandlers =
      handlerMinKb === handlerMaxKb ? `${handlerMinKb} KB` : `${handlerMinKb} to ${handlerMaxKb} KB`;
    const expectedNext = `${formatKb(nextBytes)} KB`;

    const checkSize = (needle, expected) => {
      const row = findRow(needle);
      if (!row) {
        problems.push(`docs/runtime.md: missing bundle size row matching "${needle}"`);
        return;
      }
      if (!row[1].includes(expected)) {
        problems.push(
          `docs/runtime.md: bundle size row "${row[0]}" has "${row[1]}", expected "${expected}" (from report.md)`,
        );
      }
    };

    checkSize("identify", expectedCore);
    checkSize("/express", expectedHandlers);
    checkSize("/next", expectedNext);
  }

  return problems;
}

export function checkBenchmarksSummary(dir) {
  const problems = [];
  const doc = readText(dir, "BENCHMARKS.md", problems);
  const runs = [1, 2, 3].map((i) => readJson(dir, `benchmark/runtime/results/windows-${i}.json`, problems));
  if (doc === null || runs.some((r) => r === null)) return problems;

  const runtimeSection = extractSection(doc, "## Runtime");
  if (!runtimeSection) {
    problems.push("BENCHMARKS.md: missing '## Runtime' section");
    return problems;
  }

  const medians = [];
  const negatives = [];
  let rounds = null;

  for (let i = 0; i < runs.length; i++) {
    const data = runs[i];
    const col = Object.fromEntries((data.columns ?? []).map((name, idx) => [name, idx]));
    const rows = (data.samples ?? []).filter(
      (s) =>
        s[col.baseline] === "plain: new Error, throw, catch" &&
        s[col.callsign] === "Callsign: identify(new Error), throw, catch",
    );
    if (!rows.length) {
      problems.push(`benchmark/runtime/results/windows-${i + 1}.json: no paired throw/catch samples found`);
      return problems;
    }
    const deltas = rows.map((r) => r[col.deltaNs]);
    medians.push(Math.round(median(deltas)));
    negatives.push(deltas.filter((d) => d < 0).length);
    rounds = rows.length;
  }

  const [m1, m2, m3] = medians;
  const [n1, n2, n3] = negatives;

  const medianRe = new RegExp(`\\b${m1},\\s*${m2},?\\s+and\\s+${m3}\\s*ns\\b`);
  if (!medianRe.test(runtimeSection)) {
    problems.push(
      `BENCHMARKS.md: Runtime section must report median additional times "${m1}, ${m2} and ${m3} ns" (from windows-1..3.json)`,
    );
  }

  const negRe = new RegExp(`\\b${n1},\\s*${n2},?\\s+and\\s+${n3}\\s+of\\s+${rounds}\\b`);
  if (!negRe.test(runtimeSection)) {
    problems.push(
      `BENCHMARKS.md: Runtime section must report negative rounds "${n1}, ${n2} and ${n3} of ${rounds}" (from windows-1..3.json)`,
    );
  }

  return problems;
}

export function checkFailureCandidatesDoc(dir) {
  const problems = [];
  const results = readJson(dir, "benchmark/failures/results/results.json", problems);
  const doc = readText(dir, "docs/failure-candidates.md", problems);
  if (results === null || doc === null) return problems;

  const byPattern = results?.labeled?.holdout?.candidatePrecisionByPattern;
  const catchAll = byPattern?.["catch-block"];
  const high = byPattern?.["catch-block/high"];
  const medium = byPattern?.["catch-block/medium"];
  const low = byPattern?.["catch-block/low"];

  if (!catchAll || !high || !medium || !low) {
    problems.push(
      "benchmark/failures/results/results.json: missing labeled.holdout.candidatePrecisionByPattern catch-block buckets",
    );
    return problems;
  }

  const section = extractSection(doc, "## How accurate it is");
  if (!section) {
    problems.push("docs/failure-candidates.md: missing '## How accurate it is' section");
    return problems;
  }

  const tables = parseMarkdownTables(section);
  const table = tables[0];
  if (!table) {
    problems.push("docs/failure-candidates.md: missing results table in '## How accurate it is'");
    return problems;
  }

  const expectedPct = ((catchAll.realFailures / catchAll.reported) * 100).toFixed(1);
  const expectedCount = `${catchAll.realFailures} of ${catchAll.reported}`;
  const catchRow = table.rows.find((r) => /catch-block candidates/i.test(r[0]));
  if (!catchRow) {
    problems.push("docs/failure-candidates.md: missing catch-block candidates row");
  } else {
    if (!catchRow[1].includes(`${expectedPct}%`) || !catchRow[1].includes(expectedCount)) {
      problems.push(
        `docs/failure-candidates.md: catch-block row has "${catchRow[1]}", expected "${expectedPct}%" and "${expectedCount}" (from benchmark/failures/results/results.json)`,
      );
    }
  }

  const confRow = table.rows.find((r) => /by confidence/i.test(r[0]));
  if (!confRow) {
    problems.push("docs/failure-candidates.md: missing '...by confidence' row");
  } else {
    for (const [label, bucket] of [
      ["high", high],
      ["medium", medium],
      ["low", low],
    ]) {
      const expected = `${label} ${bucket.realFailures} of ${bucket.reported}`;
      if (!new RegExp(`\\b${label}\\s+${bucket.realFailures}\\s+of\\s+${bucket.reported}\\b`, "i").test(confRow[1])) {
        problems.push(
          `docs/failure-candidates.md: confidence row has "${confRow[1]}", expected "${expected}" (from benchmark/failures/results/results.json)`,
        );
      }
    }
  }

  return problems;
}

export function checkCliScaleReadme(dir) {
  const problems = [];
  const compatReadme = readText(dir, "benchmark/compat/README.md", problems);
  const cliScaleReadme = readText(dir, "benchmark/cli-scale/README.md", problems);
  if (compatReadme === null || cliScaleReadme === null) return problems;

  const winSection = extractSection(compatReadme, "## Windows replication");
  const winTables = winSection ? parseMarkdownTables(winSection) : [];
  const nextRow = winTables[0]?.rows.find((r) => r[0] === "Next.js");
  if (!nextRow) {
    problems.push("benchmark/compat/README.md: missing Next.js row in '## Windows replication' table");
    return problems;
  }

  const throwsMatch = /^\d+\/(\d+)$/.exec(nextRow[1] ?? "");
  const sitesMatch = /^(\d+)$/.exec(nextRow[2] ?? "");
  if (!throwsMatch || !sitesMatch) {
    problems.push(
      `benchmark/compat/README.md: could not parse Next.js counts from "${nextRow[1]}" and "${nextRow[2]}"`,
    );
    return problems;
  }

  const expectedThrows = Number(throwsMatch[1]);
  const expectedSites = Number(sitesMatch[1]);

  const cacheSection = extractSection(cliScaleReadme, "### Incremental scanning and caching");
  if (!cacheSection) {
    problems.push("benchmark/cli-scale/README.md: missing '### Incremental scanning and caching' section");
    return problems;
  }

  if (!hasNumber(cacheSection, expectedThrows) || !hasNumber(cacheSection, expectedSites)) {
    problems.push(
      `benchmark/cli-scale/README.md: Next.js reference must match benchmark/compat/README.md (${formatInt(expectedThrows)} throws and ${formatInt(expectedSites)} identified sites)`,
    );
  }

  return problems;
}

export function classifyCronSchedule(cronExpr) {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [, , dom, month, dow] = parts;
  if (dom === "*" && month === "*" && dow === "*") return "nightly";
  if (dom === "*" && month === "*" && dow !== "*") return "weekly";
  if (dom !== "*" && month === "*" && dow === "*") return "monthly";
  return null;
}

export function checkBenchmarkSchedule(dir) {
  const problems = [];
  const workflow = readText(dir, ".github/workflows/compat.yml", problems);
  const readme = readText(dir, "benchmark/README.md", problems);
  if (workflow === null || readme === null) return problems;

  const cronMatch = /^\s*-\s*cron:\s*["']?([^"'#\n]+)["']?/m.exec(workflow);
  if (!cronMatch) {
    problems.push(".github/workflows/compat.yml: missing schedule cron expression");
    return problems;
  }

  const cronExpr = cronMatch[1].trim();
  const expectedFreq = classifyCronSchedule(cronExpr);
  if (!expectedFreq) {
    problems.push(`.github/workflows/compat.yml: unrecognized cron schedule "${cronExpr}"`);
    return problems;
  }

  const tables = parseMarkdownTables(readme);
  const compatRow = tables[0]?.rows.find((r) => /\[compat\]/i.test(r[0]));
  if (!compatRow) {
    problems.push("benchmark/README.md: missing compat row in benchmarks table");
    return problems;
  }

  const ciCell = compatRow[2] ?? "";
  const allowedTerms = expectedFreq === "nightly" ? ["nightly", "daily"] : [expectedFreq];
  const conflictingTerms = ["nightly", "daily", "weekly", "monthly"].filter((t) => !allowedTerms.includes(t));

  if (!allowedTerms.some((term) => new RegExp(`\\b${term}\\b`, "i").test(ciCell))) {
    problems.push(
      `benchmark/README.md: compat row says "${ciCell}", expected "${expectedFreq}" to match .github/workflows/compat.yml cron "${cronExpr}"`,
    );
  }
  for (const wrong of conflictingTerms) {
    if (new RegExp(`\\b${wrong}\\b`, "i").test(ciCell)) {
      problems.push(
        `benchmark/README.md: compat row says "${ciCell}" (contradicts .github/workflows/compat.yml ${expectedFreq} cron "${cronExpr}")`,
      );
    }
  }

  return problems;
}

export function checkAll(dir) {
  const problems = [
    ...checkRuntimeDoc(dir),
    ...checkBenchmarksSummary(dir),
    ...checkFailureCandidatesDoc(dir),
    ...checkCliScaleReadme(dir),
    ...checkBenchmarkSchedule(dir),
  ];
  return { checks: 5, problems };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { checks, problems } = checkAll(root);
  if (problems.length) {
    console.error(`check-benchmark-docs: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`check-benchmark-docs: ${checks} benchmark docs ok`);
}
