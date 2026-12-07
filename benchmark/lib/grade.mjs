// Grades one finished run. All checks are mechanical; nothing is judged by a model.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { ANSWER_FILE } from "./prompt.mjs";
import { gitDiffStat, callsignCheck, runAcceptance } from "./workspace.mjs";

export const LINE_TOLERANCE = 3;

export function readAnswer(ws) {
  const path = join(ws, ANSWER_FILE);
  if (!existsSync(path)) return { present: false };
  try {
    const raw = readFileSync(path, "utf8");
    const json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    return { present: true, valid: true, ...json };
  } catch {
    return { present: true, valid: false };
  }
}

export function normalizeFile(ws, file) {
  if (typeof file !== "string") return undefined;
  let f = file.trim().replace(/\\/g, "/").replace(/:\d+(:\d+)?$/, "");
  if (isAbsolute(f)) f = relative(ws, f).replace(/\\/g, "/");
  return f.replace(/^\.\//, "");
}

export function gradeLocation(ws, answer, info) {
  const file = normalizeFile(ws, answer.file);
  const line = Number(answer.line);
  const fn = typeof answer.function === "string" ? answer.function.trim() : "";
  const fileCorrect = file === info.location.file;
  const lineCorrect = fileCorrect && Number.isFinite(line) && Math.abs(line - info.throwLine) <= LINE_TOLERANCE;
  const symbol = info.location.symbol ?? "";
  const functionCorrect = fileCorrect && fn !== "" && (fn === symbol || fn.endsWith("." + symbol) || fn.replace(/\(\)$/, "") === symbol);
  return { reportedFile: file, reportedLine: Number.isFinite(line) ? line : null, fileCorrect, lineCorrect, functionCorrect };
}

export function gradeRun({ ws, task, group, info }) {
  const answer = readAnswer(ws);
  const location = answer.valid ? gradeLocation(ws, answer, info) : { fileCorrect: false, lineCorrect: false, functionCorrect: false };
  const { changedFiles } = gitDiffStat(ws);
  const testsModified = changedFiles.some((f) => f.startsWith("test/") && !isNewFile(ws, f));
  const acceptance = runAcceptance(ws, task);
  const result = {
    answerPresent: answer.present,
    answerValid: Boolean(answer.valid),
    rootCause: answer.rootCause,
    ...location,
    hiddenTestsPassed: acceptance.hidden.ok,
    visibleTestsPassed: acceptance.visible.ok,
    fixed: acceptance.passed,
    changedFiles,
    testsModified,
  };
  if (group === "C") {
    const check = callsignCheck(ws);
    result.callsignCheckPassed = check.ok;
  }
  return result;
}

/** Files under test/ that didn't exist in the initial commit are new tests, which are allowed. */
function isNewFile(ws, file) {
  return !trackedAtHead(ws, file);
}

function trackedAtHead(ws, file) {
  try {
    execFileSync("git", ["cat-file", "-e", `HEAD:${file}`], { cwd: ws, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
