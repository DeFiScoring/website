// Outage evidence for a release candidate (#246, #250).
//
// test/causal-outage.mjs follows a provider failure through the real worker
// handlers and browser modules, and can write what it saw as a
// release-evidence/1 bundle. runOutageSuite() runs it; addOutageSuite() adds
// its no_fabrication cases to the candidate's bundle. Its contract evidence is
// judged inside the suite, on the suite's own clock, and is not copied.
//
// Fail-closed: a suite that fails, cannot start or writes nothing readable adds
// no case and says why. Cases from a failing run are never used.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const OUTAGE_SUITE = "test/causal-outage.mjs";

export function runOutageSuite(root, { suite = OUTAGE_SUITE, timeout = 60e3 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "outage-evidence-"));
  const out = path.join(dir, "bundle.json");
  try {
    const r = spawnSync(process.execPath, ["--no-warnings", suite], { cwd: root, encoding: "utf8", timeout, maxBuffer: 64 << 20, env: { ...process.env, CAUSAL_EVIDENCE_OUT: out } });
    let bundle = null;
    try { bundle = JSON.parse(readFileSync(out, "utf8")); } catch { /* reported as missing below */ }
    return { exit: r.status, signal: r.signal, bundle };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function addOutageSuite(bundle, { exit, signal = null, bundle: own }) {
  const cases = own?.gates?.no_fabrication?.cases;
  const reason = exit !== 0 ? `the suite did not pass (${signal ? `signal ${signal}` : `exit ${exit}`})`
    : !Array.isArray(cases) || !cases.length ? "the suite wrote no outage case"
      : typeof own.evaluated_at !== "string" ? "the suite did not state its clock" : null;
  if (reason) return { key: OUTAGE_SUITE, status: "error", cases: 0, reason };
  const gate = (bundle.gates.no_fabrication ||= { cases: [] });
  gate.cases.push(...cases.map((c) => ({ ...c, evaluated_at: own.evaluated_at })));
  return { key: OUTAGE_SUITE, status: "ran", cases: cases.length };
}
