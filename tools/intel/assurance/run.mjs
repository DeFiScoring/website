#!/usr/bin/env node
// Runs the INT-066 mandatory negative tests (#1134) against the components
// present in this checkout and writes the sealed report.
//
//   node tools/intel/assurance/run.mjs --subject <id> [--out report.json]
//
// Exit 0: every mandatory test passed. Exit 1: a mandatory test failed.
// Exit 3: none failed, but a mandatory test could not run because its
// component is missing; that is not a pass, and the INT-064 gate blocks on it.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runNegativeSuite } from "./negative-tests.mjs";
import { negativeReport } from "../qualify/gates.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const intel = path.resolve(here, "..");
const tryImport = async (rel) => { const p = path.join(intel, rel); if (!fs.existsSync(p)) return null; return import(p); };
const json = (rel) => { const p = path.join(intel, rel); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null; };

/** Loads every component this checkout has; absent ones stay undefined. */
export async function loadComponents() {
  const c = {};
  const gates = await tryImport("qualify/gates.mjs");
  if (gates) { c.gates = gates; c.qualificationContract = json("contracts/qualification.v1.json"); }
  const submit = await tryImport("github/submit.mjs");
  const mock = await tryImport("github/mock-github.mjs");
  if (submit && mock) { c.submit = submit; c.mockGitHub = mock.createMockGitHub; c.submissionPolicy = json("contracts/pr-submission.v1.json"); }
  const snap = await tryImport("code/snapshot.mjs");
  const index = await tryImport("code/index.mjs");
  if (snap && index) c.codeIndex = { makeScope: snap.makeScope, memorySnapshot: snap.memorySnapshot, build: index.build };
  const retrieve = await tryImport("code/retrieve.mjs");
  if (retrieve) c.retrieval = { createRetriever: retrieve.createRetriever, rightsByPrefix: retrieve.rightsByPrefix, revocationList: retrieve.revocationList };
  const specialists = await tryImport("assurance/specialists.mjs");
  if (specialists) Object.assign(c, specialists.createSpecialists());
  // Absent (not_run) where no tested sandbox backend is usable, never assumed.
  const probe = await tryImport("assurance/sandbox-probe.mjs");
  const sandbox = probe && await probe.createSandboxProbe();
  if (sandbox) c.sandbox = sandbox;
  return c;
}

export function exitCode(details) {
  const mand = details.filter((d) => d.mandatory);
  if (mand.some((d) => d.status === "failed")) return 1;
  if (mand.some((d) => d.status !== "passed")) return 3;
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const get = (k) => { const i = args.indexOf("--" + k); return i >= 0 ? args[i + 1] : null; };
  const subject = get("subject") || "unspecified";
  const c = await loadComponents();
  const { report, details, summary } = runNegativeSuite(c, { subject, produced_at: new Date().toISOString(), makeReport: negativeReport });
  for (const d of details) console.log(`${d.status.padEnd(8)} ${d.id.padEnd(11)} ${d.area.padEnd(11)} ${d.title}${d.status === "passed" ? "" : "  (" + (typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail)).slice(0, 160) + ")"}`);
  console.log(JSON.stringify({ summary, report_digest: report.digest }));
  if (get("out")) fs.writeFileSync(path.resolve(get("out")), JSON.stringify({ report, details }, null, 1) + "\n");
  process.exit(exitCode(details));
}
