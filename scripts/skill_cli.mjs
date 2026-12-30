#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const distMod = resolve(process.cwd(), "dist/verify_repair.js");
if (!existsSync(distMod)) {
  console.error("Missing dist/verify_repair.js. Run `npm run build` first.");
  process.exit(1);
}
const { loadRubric, repairReportLoop, verifyReport } = await import(distMod);

const args = process.argv.slice(2);
const cmd = args[0];
function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}
const hasFlag = (name) => args.includes(name);

const fixturePath = flag("--fixture");
const rubricPath = resolve(flag("--rubric") ?? "rubric.json");
if (!["inspect", "repair"].includes(cmd ?? "") || !fixturePath) {
  console.error("Usage: node scripts/skill_cli.mjs <inspect|repair> --fixture <path> [--rubric <path>] [--approve] [--out <path>] [--ledger <path>]");
  process.exit(1);
}
if (!existsSync(fixturePath)) {
  console.error(`Fixture not found: ${fixturePath}`);
  process.exit(1);
}

const report = JSON.parse(readFileSync(fixturePath, "utf8"));
const rubric = loadRubric(rubricPath);

if (cmd === "inspect") {
  console.log(JSON.stringify(verifyReport(report, rubric), null, 2));
  process.exit(0);
}

const approve = hasFlag("--approve");
const outPath = flag("--out");
const ledgerPath = flag("--ledger");
const result = repairReportLoop(report, rubric, approve && ledgerPath ? { ledgerPath } : {});
let wroteFiles = false;
if (approve && outPath) {
  writeFileSync(outPath, `${JSON.stringify(result.report, null, 2)}\n`, "utf8");
  wroteFiles = true;
} else if (approve && ledgerPath) {
  wroteFiles = true;
}

console.log(JSON.stringify({
  initialScore: result.initialScore,
  finalScore: result.finalScore,
  passed: result.passed,
  roundsExecuted: result.roundsExecuted,
  humanIssues: result.humanIssues,
  approvalRequired: !approve,
  wroteFiles,
}, null, 2));
