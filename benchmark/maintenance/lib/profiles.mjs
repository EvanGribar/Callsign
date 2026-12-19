// The approaches being compared, each paired with a model of how the developer behaves.
//
// Every profile gets the same scripted change, then reacts to it in its own way. A profile only
// does what its description says; anything it doesn't do stays in the project and is measured as
// drift. Every hand edit to source, the catalog or the registry counts as one manual edit
// (rewriting one code, adding or updating one catalog entry, resolving one conflicted file).
// Running a command is not an edit; it is counted separately as a tool run.
import { lintErrorCodes } from "../baseline/check-error-codes.mjs";
import {
  CATALOG,
  REGISTRY,
  callsign,
  git,
  readCatalog,
  recodeManual,
  scanSites,
  uniqueConventionalCode,
  unwrapIdentify,
  wrapManual,
  writeCatalog,
} from "./workspace.mjs";

export const PROFILES = {
  "callsign-ci": {
    form: "callsign",
    label: "Callsign, CI-driven",
    description:
      "Runs `callsign generate` after each change (as the agent skill says), then fixes only what `callsign check` reports in CI, following its fix hints.",
    respond: (ctx) => respondCallsign(ctx, { fixAmbiguous: false }),
  },
  "callsign-careful": {
    form: "callsign",
    label: "Callsign, careful",
    description: "As above, and also acts on the `ambiguous` list that `generate` prints (check does not fail on it).",
    respond: (ctx) => respondCallsign(ctx, { fixAmbiguous: true }),
  },
  "manual-careful": {
    form: "manual",
    label: "Hand-written, careful",
    description:
      "Hand-written unique codes and a hand-kept catalog, maintained perfectly: every code, catalog entry, rename, move, " +
      "message edit and removal is updated by hand, retired codes are kept and never reused. Measures the work, not the drift.",
    respond: respondManualCareful,
  },
  "manual-registry": {
    form: "manual",
    label: "Hand-written + registry CI",
    description: "Reserve all active and retired names, lint metadata and uniqueness, then manually repair only on CI failure.",
    respond: respondRegistry,
  },
  "manual-lint": {
    form: "manual",
    label: "Hand-written + homemade lint, CI-driven",
    description:
      "Codes every new throw they write (name derived from the message) and adds it to the catalog, then fixes only what " +
      "baseline/check-error-codes.mjs reports in CI.",
    respond: respondManualLint,
  },
  "manual-none": {
    form: "manual",
    label: "Hand-written, no checks",
    description:
      "Codes every new throw they write and adds it to the catalog, out of habit. Nothing checks the rest.",
    respond: respondManualHabit,
  },
};

export const CAREFUL = ["callsign-careful", "manual-careful"];
export const CI_DRIVEN = ["callsign-ci", "manual-lint", "manual-none"];

// --- Callsign ---------------------------------------------------------------------------------

function respondCallsign(ctx, { fixAmbiguous }) {
  const generate = () => {
    ctx.toolRuns++;
    const r = callsign(ctx.ws, ["generate"], ctx.seed(`generate`));
    if (r.status === 2) throw new Error(`callsign generate could not run: ${JSON.stringify(r.json.error)}`);
    ctx.generatedFiles += r.json.filesChanged.length;
    return r.json;
  };
  const check = () => {
    ctx.toolRuns++;
    return callsign(ctx.ws, ["check"], ctx.seed("check")).json;
  };

  let gen = generate();
  if (fixAmbiguous && gen.ambiguous.length > 0 && ctx.event.refactorAmbiguous) {
    ctx.event.refactorAmbiguous(ctx.ws);
    ctx.edit("restructure an ambiguous throw so Callsign can identify it");
    gen = generate();
  }
  ctx.notes.ambiguous = gen.ambiguous.length;

  let result = check();
  ctx.ci(result.ok ? [] : result.issues.map((i) => i.type));
  for (let round = 0; !result.ok && round < 3; round++) {
    if (!result.issues.some((i) => i.type === "duplicate-identifier")) break; // nothing else is fixable by hand here; left as measured drift
    // check's fix hint: `generate --fix-duplicates` keeps the code on the original and recodes copies.
    ctx.toolRuns++;
    const fixed = callsign(ctx.ws, ["generate", "--fix-duplicates"], ctx.seed("fix-duplicates")).json;
    ctx.generatedFiles += fixed.filesChanged.length;
    // What it can't decide, the docs say to fix by hand: remove identify(...) from the copy, then generate.
    const left = (fixed.duplicates ?? []).filter((d) => !d.fixable).map((d) => d.code);
    if (left.length) {
      const sites = scanSites(ctx.ws);
      for (const code of left) {
        for (const site of ctx.pickCopies(sites.filter((s) => s.code === code))) {
          unwrapIdentify(ctx.ws, site);
          ctx.edit("remove identify() from a copied error");
        }
      }
      generate();
    }
    result = check();
  }
  ctx.ciFinal(result.ok);
}

/** Merge conflict in the registry: `check`'s fix hint is `generate`, which combines both sides (docs/configuration.md). */
export function resolveCallsignConflict(ctx, files) {
  for (const file of files) {
    if (file !== REGISTRY) throw new Error(`unexpected conflict in ${file}`);
  }
  ctx.toolRuns++;
  const r = callsign(ctx.ws, ["generate"], ctx.seed("resolve-conflict"));
  ctx.generatedFiles += r.json.filesChanged.length;
  if (r.status !== 0 || !r.json.registry.resolvedConflict) {
    throw new Error(`callsign generate did not resolve the registry conflict: ${JSON.stringify(r.json)}`);
  }
}

// --- Hand-written codes -----------------------------------------------------------------------

function naturalName(truthEntry) {
  return truthEntry.name ?? uniqueConventionalCode(truthEntry.message);
}

function freeName(base, taken) {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}_${n}`)) return `${base}_${n}`;
}

function entryFor(site) {
  return { status: "active", file: site.file, symbol: site.symbol, message: site.message };
}

/** What every hand-coding developer does out of habit: code the throws they just wrote. */
function codeNewThrows(ctx, { checkCatalog }) {
  const catalog = readCatalog(ctx.ws);
  const sites = scanSites(ctx.ws);
  const taken = new Set([...Object.keys(catalog), ...sites.map((s) => s.code).filter(Boolean)]);
  for (const id of ctx.touched) {
    const site = ctx.siteOf(id, sites);
    if (!site || site.code) continue;
    const name = checkCatalog ? freeName(naturalName(ctx.truth.byId(id)), taken) : naturalName(ctx.truth.byId(id));
    taken.add(name);
    wrapManual(ctx.ws, site, name);
    ctx.edit("write a code for a new error");
    catalog[name] = entryFor({ ...site, code: name });
    ctx.edit("add a catalog entry");
  }
  writeCatalog(ctx.ws, catalog);
}

function respondManualHabit(ctx) {
  codeNewThrows(ctx, { checkCatalog: false });
}

// Uses the fixture's source reader, never the event identity map, to decide whether CI fails.
export function registryIssues(sites, catalog) {
  const seen = new Set();
  const issues = new Set();
  for (const site of sites) {
    if (!site.code) { issues.add("missing-code"); continue; }
    if (seen.has(site.code)) issues.add("duplicate-code");
    seen.add(site.code);
    const entry = catalog[site.code];
    if (!entry) issues.add("missing-entry");
    else if (entry.status === "retired") issues.add("retired-code");
    else if (Object.entries(entryFor(site)).some(([key, value]) => entry[key] !== value)) issues.add("stale-entry");
  }
  for (const [code, entry] of Object.entries(catalog)) {
    if (entry.status === "active" && !seen.has(code)) issues.add("orphaned-entry");
  }
  return [...issues].sort();
}

function respondRegistry(ctx) {
  codeNewThrows(ctx, { checkCatalog: true });
  const check = () => {
    ctx.toolRuns++;
    return registryIssues(scanSites(ctx.ws), readCatalog(ctx.ws));
  };
  const issues = check();
  ctx.ci(issues);
  if (issues.length) respondManualCareful(ctx);
  ctx.ciFinal(!issues.length || check().length === 0);
}

function respondManualLint(ctx) {
  codeNewThrows(ctx, { checkCatalog: false });
  let issues = lintErrorCodes(ctx.ws);
  ctx.toolRuns++;
  ctx.ci(issues.map((i) => i.type));
  for (let round = 0; issues.length > 0 && round < 5; round++) {
    const catalog = readCatalog(ctx.ws);
    const sites = scanSites(ctx.ws);
    const taken = new Set([...Object.keys(catalog), ...sites.map((s) => s.code).filter(Boolean)]);
    for (const issue of issues) {
      if (issue.type === "missing-code") {
        const site = sites.find((s) => s.file === issue.file && s.line === issue.line);
        const name = freeName(naturalName(ctx.truthOfSite(site)), taken);
        taken.add(name);
        wrapManual(ctx.ws, site, name);
        ctx.edit("write a code for an uncoded error");
      } else if (issue.type === "duplicate-code") {
        for (const site of ctx.pickCopies(sites.filter((s) => s.code === issue.code))) {
          const name = freeName(issue.code, taken);
          taken.add(name);
          recodeManual(ctx.ws, site, name);
          ctx.edit("rename a duplicated code");
        }
      }
    }
    // Catalog fixes use the source as it is after the renames above.
    const after = scanSites(ctx.ws);
    for (const issue of issues) {
      if (issue.type === "not-in-catalog") {
        const site = after.find((s) => s.code === issue.code);
        catalog[issue.code] = entryFor(site);
        ctx.edit("add a catalog entry");
      } else if (issue.type === "unused-catalog-entry") {
        delete catalog[issue.code];
        ctx.edit("delete an unused catalog entry");
      }
    }
    writeCatalog(ctx.ws, catalog);
    issues = lintErrorCodes(ctx.ws);
    ctx.toolRuns++;
  }
  ctx.ciFinal(issues.length === 0);
}

function respondManualCareful(ctx) {
  const catalog = readCatalog(ctx.ws);
  let sites = scanSites(ctx.ws);
  const taken = new Set([...Object.keys(catalog), ...sites.map((s) => s.code).filter(Boolean)]);
  // 1. Code every uncoded error, never reusing a name the catalog has ever held.
  for (const e of ctx.truth.present()) {
    const site = ctx.siteOf(e.id, sites);
    if (site.code) continue;
    const name = freeName(naturalName(e), taken);
    taken.add(name);
    wrapManual(ctx.ws, site, name);
    ctx.edit("write a code for a new error");
  }
  // 2. Give copies their own code.
  sites = scanSites(ctx.ws);
  const byCode = Map.groupBy(sites.filter((s) => s.code), (s) => s.code);
  for (const [code, group] of byCode) {
    if (group.length < 2) continue;
    for (const site of ctx.pickCopies(group)) {
      const name = freeName(code, taken);
      taken.add(name);
      recodeManual(ctx.ws, site, name);
      ctx.edit("rename a duplicated code");
    }
  }
  // 3. Bring every catalog entry up to date; retire entries whose error is gone.
  sites = scanSites(ctx.ws);
  const inSource = new Set();
  for (const site of sites) {
    inSource.add(site.code);
    const want = entryFor(site);
    const have = catalog[site.code];
    if (!have) {
      catalog[site.code] = want;
      ctx.edit("add a catalog entry");
    } else if (JSON.stringify(have) !== JSON.stringify(want)) {
      catalog[site.code] = want;
      ctx.edit("update a catalog entry");
    }
  }
  for (const [code, entry] of Object.entries(catalog)) {
    if (entry.status === "active" && !inSource.has(code)) {
      catalog[code] = { ...entry, status: "retired" };
      ctx.edit("mark a catalog entry retired");
    }
  }
  writeCatalog(ctx.ws, catalog);
}

/**
 * Merge conflict in the hand-kept catalog. Both sides are valid JSON objects; the developer
 * combines them. When both sides added the same code, only one entry can stay: the careful
 * developer keeps main's and fixes the rest in their normal pass; the others keep the incoming one.
 */
export function resolveManualConflict(ctx, files, profileName) {
  for (const file of files) {
    if (file !== CATALOG) throw new Error(`unexpected conflict in ${file}`);
    const ours = JSON.parse(git(ctx.ws, ["show", `:2:${file}`]).stdout);
    const theirs = JSON.parse(git(ctx.ws, ["show", `:3:${file}`]).stdout);
    const merged = ["manual-careful", "manual-registry"].includes(profileName) ? { ...theirs, ...ours } : { ...ours, ...theirs };
    writeCatalog(ctx.ws, merged);
    ctx.edit("resolve the catalog merge conflict");
  }
}
