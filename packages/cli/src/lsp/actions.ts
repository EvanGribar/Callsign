import { existsSync, readFileSync } from "node:fs";
import { resolveDuplicate } from "../duplicates.js";
import { planFileRewrite } from "../generate.js";
import { mintCode } from "../ids.js";
import { restorableCodes } from "../restore.js";
import { findReuses, retiredHistory } from "../integrity.js";
import { findDuplicates, reconcile, registryPath, serializeRegistry } from "../registry.js";
import type { ErrorSite, FileScan } from "../scan-types.js";
import { splitSites } from "../sites.js";
import { collectProjectValidSites } from "./diagnostics.js";
import {
  LineIndex,
  pathToUri,
  rangesOverlap,
  type CodeAction,
  type CodeActionParams,
  type Diagnostic,
  type Range,
  type TextEdit,
  type WorkspaceEdit,
} from "./protocol.js";
import type { ProjectState } from "./workspace.js";

export interface ClientEditCapabilities {
  documentChanges: boolean;
  createResource: boolean;
}

function siteRange(index: LineIndex, site: ErrorSite, preferCode: boolean): Range {
  if (preferCode && site.codeStart !== null && site.codeEnd !== null) {
    return index.rangeAt(site.codeStart, site.codeEnd);
  }
  return index.rangeAt(site.start, site.end);
}

function collectTakenCodes(project: ProjectState): Set<string> {
  const taken = new Set<string>(Object.keys(project.registry?.errors ?? {}));
  for (const fs of project.fileScans.values()) {
    for (const s of fs.sites) {
      if (s.code) taken.add(s.code);
    }
  }
  return taken;
}

function buildWorkspaceEdit(
  project: ProjectState,
  docUri: string,
  docVersion: number | null,
  sourceEdits: TextEdit[],
  nextValidSites: ErrorSite[],
  caps: ClientEditCapabilities,
): WorkspaceEdit {
  const { namespace, registry: regRel } = project.loaded.config;
  const regAbs = registryPath(project.loaded.root, regRel);
  const regUri = pathToUri(regAbs);
  const { registry: nextRegistry } = reconcile(namespace, nextValidSites, project.registry);
  const nextRegText = serializeRegistry(nextRegistry);

  const regExists = existsSync(regAbs);
  const currentRegText = regExists ? readFileSync(regAbs, "utf8") : null;
  const regChanged = currentRegText !== nextRegText;

  const regEdits: TextEdit[] = regChanged
    ? [
        {
          range: currentRegText !== null ? new LineIndex(currentRegText).fullRange() : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          newText: nextRegText,
        },
      ]
    : [];

  if (regChanged && !regExists && caps.documentChanges && caps.createResource) {
    return {
      documentChanges: [
        { textDocument: { uri: docUri, version: docVersion }, edits: sourceEdits },
        { kind: "create", uri: regUri, options: { ignoreIfExists: true } },
        { textDocument: { uri: regUri, version: null }, edits: regEdits },
      ],
    };
  }

  const changes: Record<string, TextEdit[]> = { [docUri]: sourceEdits };
  if (regEdits.length > 0) changes[regUri] = regEdits;
  return { changes };
}

function matchingDiagnostics(diagnostics: Diagnostic[], code: string, range: Range): Diagnostic[] {
  return diagnostics.filter((d) => d.source === "callsign" && d.code === code && rangesOverlap(d.range, range));
}

export function computeCodeActions(
  project: ProjectState,
  relPath: string,
  docUri: string,
  docVersion: number | null,
  text: string,
  params: CodeActionParams,
  caps: ClientEditCapabilities,
): CodeAction[] {
  const fileScan = project.fileScans.get(relPath);
  if (!fileScan || project.fileProblems.has(relPath)) return [];

  const only = params.context.only;
  const wantsQuickFix = !only || only.some((k) => k === "quickfix" || k.startsWith("quickfix."));
  const wantsFixAll = !only || only.some((k) => k === "source" || k === "source.fixAll" || k === "source.fixAll.callsign");
  if (!wantsQuickFix && !wantsFixAll) return [];

  const lineIndex = new LineIndex(text);
  const { namespace } = project.loaded.config;
  const { valid, missing } = splitSites({ sites: fileScan.sites }, namespace);

  // Identify fixable duplicate copies in this file.
  const allValid = collectProjectValidSites(project, relPath, fileScan);
  const dupCopies = new Set<ErrorSite>();
  for (const dup of findDuplicates(allValid)) {
    const res = resolveDuplicate(dup, project.registry?.errors[dup.code]);
    for (const copy of res.copies) {
      if (copy.file === relPath) dupCopies.add(copy);
    }
  }

  // Identify retired-code-reused sites in this file.
  const reusedSites = new Set<ErrorSite>(
    findReuses(valid, retiredHistory(project.registry)).map((r) => r.site),
  );

  const actions: CodeAction[] = [];

  const makeAction = (
    title: string,
    kind: string,
    opts: { wrapSites?: ErrorSite[]; markSites?: ErrorSite[]; recodeSites?: ErrorSite[] },
    diags: Diagnostic[],
    isPreferred: boolean,
  ): CodeAction | null => {
    const taken = collectTakenCodes(project);
    const restorable = restorableCodes(
      project.registry,
      [...project.fileScans].flatMap(([path, scan]) => (path === relPath ? fileScan : scan).sites),
    );
    const mint = (site: ErrorSite) => restorable.get(site) ?? mintCode(namespace, taken);
    const plan = planFileRewrite(fileScan, project.loaded.root, {
      ...opts,
      mint,
      index: project.scan.index,
      foreignIndex: project.scan.foreignIndex,
    });
    if (!plan) return null;

    const sourceEdits: TextEdit[] = plan.edits.map((e) => ({
      range: lineIndex.rangeAt(e.start, e.end),
      newText: e.newText,
    }));
    const recodedOld = new Set(plan.recoded.map((r) => r.from));
    const nextValid = [
      ...allValid.filter((s) => !recodedOld.has(s)),
      ...plan.assigned,
      ...plan.recoded.map((r) => r.to),
    ];
    const edit = buildWorkspaceEdit(project, docUri, docVersion, sourceEdits, nextValid, caps);
    return {
      title,
      kind,
      ...(diags.length > 0 ? { diagnostics: diags } : {}),
      ...(isPreferred ? { isPreferred: true } : {}),
      edit,
    };
  };

  if (wantsQuickFix) {
    // 1. Missing identifiers intersecting params.range
    for (const site of missing) {
      const range = siteRange(lineIndex, site, false);
      if (!rangesOverlap(range, params.range)) continue;
      const isMark = site.type === "failure-site";
      const action = makeAction(
        isMark ? "Assign Callsign code to failure mark" : "Assign Callsign error code",
        "quickfix",
        isMark ? { wrapSites: [], markSites: [site] } : { wrapSites: [site], markSites: [] },
        matchingDiagnostics(params.context.diagnostics, "missing-identifier", range),
        true,
      );
      if (action) actions.push(action);
    }

    // 2. Fixable duplicate copies intersecting params.range
    for (const site of dupCopies) {
      const range = siteRange(lineIndex, site, true);
      if (!rangesOverlap(range, params.range)) continue;
      const action = makeAction(
        `Assign new Callsign code to duplicate copy (${site.code})`,
        "quickfix",
        { wrapSites: [], markSites: [], recodeSites: [site] },
        matchingDiagnostics(params.context.diagnostics, "duplicate-identifier", range),
        true,
      );
      if (action) actions.push(action);
    }

    // 3. Reused retired codes intersecting params.range
    for (const site of reusedSites) {
      const range = siteRange(lineIndex, site, true);
      if (!rangesOverlap(range, params.range)) continue;
      const action = makeAction(
        `Assign new Callsign code (replace retired ${site.code})`,
        "quickfix",
        { wrapSites: [], markSites: [], recodeSites: [site] },
        matchingDiagnostics(params.context.diagnostics, "retired-code-reused", range),
        true,
      );
      if (action) actions.push(action);
    }
  }

  if (wantsFixAll) {
    const allRecode = [...new Set<ErrorSite>([...dupCopies, ...reusedSites])];
    if (missing.length > 0 || allRecode.length > 0) {
      const fixAll = makeAction(
        "Fix all Callsign issues in this file",
        "source.fixAll.callsign",
        { recodeSites: allRecode },
        [],
        false,
      );
      if (fixAll) actions.push(fixAll);
    }
  }

  return actions;
}
