// One machine-readable final line per suite (#593):
//
//   suite-result {"suite":"research-detail","passed":662,"failed":0,"total":662}
//
// test/lib/run-summary.mjs reads it while the suite streams, checks the suite
// id against the file it started, and checks the totals against the PASS and
// FAIL lines it counted. Call it last, instead of process.exit():
//
//   import { suiteResult } from "./lib/suite-result.mjs";
//   suiteResult(passed, failed);   // sets process.exitCode, never exits
//
// The suite id defaults to DEFI_SUITE_ID (set by the runner) or the file name.
import path from "node:path";

export const SUITE_RESULT_PREFIX = "suite-result ";

export function suiteId(argv1 = process.argv[1] || "") {
  return process.env.DEFI_SUITE_ID || path.basename(argv1).replace(/\.[cm]?js$/, "");
}

export function suiteResult(passed, failed = 0, { suite = suiteId(), log = console.log } = {}) {
  const line = SUITE_RESULT_PREFIX + JSON.stringify({ suite, passed, failed, total: passed + failed });
  log(line);
  if (failed > 0 || passed + failed === 0) process.exitCode = 1;
  return line;
}
