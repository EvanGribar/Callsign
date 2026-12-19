// Runs the scripted history for one profile and records what happened at each step.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IdentityTracker, mapSites, measureDrift } from "./measure.mjs";
import { PROFILES, resolveCallsignConflict, resolveManualConflict } from "./profiles.mjs";
import { EVENTS, Truth } from "./scenario.mjs";
import { callsign, commitAll, createProject, git, readCatalog, readRegistry, scanSites } from "./workspace.mjs";
import { FIXTURE_DIR } from "../../lib/workspace.mjs";

function freshTruth() {
  return Truth.fromRegistry(JSON.parse(readFileSync(join(FIXTURE_DIR, ".callsign/errors.json"), "utf8")));
}

export function runProfile(name, { keep = false } = {}) {
  const profile = PROFILES[name];
  const root = mkdtempSync(join(tmpdir(), `callsign-maint-${name}-`));
  const ws = join(root, "shop");
  createProject(profile.form, ws);
  let truth = freshTruth();
  mapSites(truth, scanSites(ws)); // the starting point must match the truth exactly
  const state = {};
  const tracker = new IdentityTracker();
  const steps = [];
  const releases = [];

  const makeCtx = (event, t, touched, label) => {
    let seedCounter = 0;
    const ctx = {
      ws,
      event,
      truth: t,
      touched,
      edits: [],
      toolRuns: 0,
      generatedFiles: 0,
      notes: {},
      ciFirst: null,
      ciPassed: null,
      edit: (what) => ctx.edits.push(what),
      ci: (issueTypes) => {
        if (ctx.ciFirst === null) ctx.ciFirst = [...new Set(issueTypes)].sort();
      },
      ciFinal: (ok) => (ctx.ciPassed = ok),
      seed: (what) => `${name}:${label}:${what}:${seedCounter++}`,
      siteOf: (id, sites) => {
        const e = t.byId(id);
        return sites.find((s) => s.file === e.file && s.symbol === e.symbol && s.message === e.message);
      },
      truthOfSite: (site) => t.present().find((e) => e.file === site.file && e.symbol === site.symbol && e.message === site.message),
      // Of several locations sharing a code, which are "the copies"? The ones this change touched;
      // otherwise every one but the oldest.
      pickCopies: (group) => {
        const withTruth = group.map((s) => ({ s, e: ctx.truthOfSite(s) }));
        const touchedOnes = withTruth.filter((x) => touched.includes(x.e.id));
        if (touchedOnes.length > 0 && touchedOnes.length < group.length) return touchedOnes.map((x) => x.s);
        return withTruth.sort((a, b) => a.e.order - b.e.order).slice(1).map((x) => x.s);
      },
    };
    return ctx;
  };

  const record = (event, ctxs, extra = {}) => {
    const m = measureDrift(ws, profile.form, truth);
    tracker.observe(event.id, m.unique);
    steps.push({
      event: event.id,
      manualEdits: ctxs.reduce((n, c) => n + c.edits.length, 0),
      editKinds: ctxs.flatMap((c) => c.edits),
      generatedFiles: ctxs.reduce((n, c) => n + c.generatedFiles, 0),
      toolRuns: ctxs.reduce((n, c) => n + c.toolRuns, 0),
      ciFirst: ctxs.at(-1)?.ciFirst ?? null,
      ciPassed: ctxs.at(-1)?.ciPassed ?? null,
      ambiguous: ctxs.at(-1)?.notes.ambiguous ?? null,
      drift: m.drift,
      ...extra,
    });
    return m;
  };

  for (const event of EVENTS) {
    if (event.kind === "release") {
      releases.push(release(name, profile, ws, truth, event, tracker));
      continue;
    }
    if (event.kind === "branches") {
      const result = runBranches(name, profile, ws, truth, event, makeCtx);
      truth = result.truth;
      record(event, result.ctxs, { conflicts: result.conflicts, branchCiPassed: result.branchCiPassed });
      commitAll(ws, `${event.id} merged`);
      continue;
    }
    event.apply(ws, state);
    const touched = event.truth(truth, state);
    const ctx = makeCtx(event, truth, touched, event.id);
    profile.respond(ctx);
    record(event, [ctx]);
    commitAll(ws, `${event.id}: ${event.title}`);
  }

  const lookups = lookupReport(profile, ws, truth, releases);
  if (!keep) rmSync(root, { recursive: true, force: true });
  return {
    profile: name,
    steps,
    releases: releases.map(({ version, blocked, drift }) => ({ version, blocked, drift })),
    codeChanges: tracker.codeChanges,
    reusedCodes: tracker.reusedCodes,
    lookups,
    workspace: keep ? ws : undefined,
  };
}

function runBranches(name, profile, ws, truth, event, makeCtx) {
  const base = git(ws, ["rev-parse", "HEAD"]).stdout.trim();
  const [first, second] = event.branches;
  const ctxs = [];
  const branchCiPassed = {};

  // Alice: branch, change, CI on the branch, merge (fast-forward).
  git(ws, ["checkout", "-q", "-b", first.name]);
  const tFirst = truth.clone();
  first.apply(ws);
  let c = makeCtx(event, tFirst, first.truth(tFirst), `${event.id}:${first.name}`);
  profile.respond(c);
  ctxs.push(c);
  branchCiPassed[first.name] = c.ciPassed;
  commitAll(ws, `${first.name}: ${event.title}`);

  // Bob: branch from the same base, change, CI on the branch.
  git(ws, ["checkout", "-q", "-b", second.name, base]);
  const tSecond = truth.clone();
  second.apply(ws);
  c = makeCtx(event, tSecond, second.truth(tSecond), `${event.id}:${second.name}`);
  profile.respond(c);
  ctxs.push(c);
  branchCiPassed[second.name] = c.ciPassed;
  commitAll(ws, `${second.name}: ${event.title}`);

  // Main: merge Alice, then Bob.
  git(ws, ["checkout", "-q", "main"]);
  git(ws, ["merge", "-q", "--ff-only", first.name]);
  const merged = truth.clone();
  first.truth(merged);
  const touched = second.truth(merged);
  const m = git(ws, ["merge", "--no-ff", "--no-edit", second.name], { allowFail: true });
  const conflicts = m.ok ? [] : git(ws, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().split("\n").filter(Boolean);
  c = makeCtx(event, merged, touched, `${event.id}:merge`);
  if (conflicts.length) {
    if (profile.form === "callsign") resolveCallsignConflict(c, conflicts);
    else resolveManualConflict(c, conflicts, name);
    git(ws, ["add", "-A"]);
    git(ws, ["commit", "-q", "--no-edit"]);
  }
  // CI on main after the merge, and the developer's usual response to it.
  profile.respond(c);
  ctxs.push(c);
  return { truth: merged, ctxs, conflicts, branchCiPassed };
}

function release(name, profile, ws, truth, event, tracker) {
  const m = measureDrift(ws, profile.form, truth);
  tracker.observe(event.id, m.unique);
  const tag = `v${event.version}`;
  let blocked = null;
  if (profile.form === "callsign") {
    const r = callsign(ws, ["manifest", "--release", event.version, "--out", `.callsign/manifests/${event.version}.json`], `${name}:${event.id}`);
    if (!r.json.ok) blocked = (r.json.issues ?? []).map((i) => i.type);
  }
  commitAll(ws, `Release ${event.version}`);
  git(ws, ["tag", tag]);
  // Codes shipped in this release, and which location each one named.
  const shipped = [];
  for (const [id, s] of m.map) if (s.code) shipped.push({ code: s.code, id, shared: m.counts.get(s.code) > 1 });
  return { version: event.version, tag, blocked, drift: m.drift, shipped };
}

/**
 * Support receives a code from a user on an old release. Can it be traced?
 *   inRelease  using that release's own data: Callsign's manifest (file:line, checked against the
 *              tagged source), or for hand-written codes `git grep` in the release tag
 *   atHead     looking the code up in today's project: Callsign's registry, or the catalog
 */
function lookupReport(profile, ws, truth, releases) {
  const out = [];
  const head = measureDrift(ws, profile.form, truth);
  const entries = profile.form === "callsign" ? readRegistry(ws) : readCatalog(ws);
  for (const r of releases) {
    const res = { version: r.version, codes: r.shipped.length, inRelease: { correct: 0, ambiguous: 0, wrong: 0, unavailable: 0 }, atHead: { correct: 0, retired: 0, wrong: 0, ambiguous: 0, notFound: 0 } };
    let manifest = null;
    if (profile.form === "callsign" && !r.blocked) {
      manifest = JSON.parse(git(ws, ["show", `${r.tag}:.callsign/manifests/${r.version}.json`]).stdout).errors;
    }
    for (const { code, id, shared } of r.shipped) {
      // In the release.
      if (shared) res.inRelease.ambiguous++;
      else if (profile.form === "callsign") {
        const e = manifest?.[code];
        if (!e) res.inRelease.unavailable++;
        else {
          const line = git(ws, ["show", `${r.tag}:${e.file}`]).stdout.split("\n")[e.line - 1] ?? "";
          if (line.includes(`"${code}"`)) res.inRelease.correct++;
          else res.inRelease.wrong++;
        }
      } else {
        const hits = git(ws, ["grep", "-n", "-F", `"${code}")`, r.tag, "--", "src"], { allowFail: true }).stdout.trim().split("\n").filter(Boolean);
        if (hits.length === 1) res.inRelease.correct++;
        else if (hits.length > 1) res.inRelease.ambiguous++;
        else res.inRelease.unavailable++;
      }
      // Today.
      const nowSites = [...head.map].filter(([, s]) => s.code === code);
      const entry = entries[code];
      if (nowSites.length > 1) res.atHead.ambiguous++;
      else if (nowSites.length === 1) {
        if (nowSites[0][0] === id) res.atHead.correct++;
        else res.atHead.wrong++;
      } else if (entry && entry.status === "retired") res.atHead.retired++;
      else res.atHead.notFound++;
    }
    out.push(res);
  }
  return out;
}
