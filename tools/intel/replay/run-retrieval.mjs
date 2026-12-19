#!/usr/bin/env node
/* Retrieval side of the held-out replay (INT-042, #1110).
 *
 *   node --permission --allow-fs-read=<code files> run-retrieval.mjs < case-input.json
 *   node --permission --allow-fs-read=<code files> run-retrieval.mjs --probe-read <path>
 *
 * evaluate.mjs starts this file once per case, in a separate Node process
 * under the permission model. The process may read only its own code. Its
 * whole input arrives on stdin, already truncated by the evaluator:
 *
 *   { case: { id, query, cutoff, issue }, records: [corpus records strictly
 *     before the cutoff], rejected: [INT-041 records recorded before the
 *     cutoff], params, k }
 *
 * So the retriever never holds the fixing commit, anything later, the other
 * cases, the corpus file or the answer key. It prints one JSON document with
 * the ranked results for every method and mode. --probe-read reports whether a
 * path is readable, so the evaluator can show that the data files are not.
 */
import fs from "node:fs";
import path from "node:path";
import { retrieve, METHODS } from "./retrieve.mjs";
import { createMemory } from "../memory/negative-knowledge.mjs";

/** Pure: the results for one case input (also used by the evaluator to re-check the child). */
export function runCase(input) {
  const { case: c, records, rejected = [], params, k = 10 } = input;
  const corpus = { records };
  const memory = createMemory();
  for (const r of rejected) memory.add(r);
  const results = [];
  for (const method of METHODS) for (const strict of [false, true]) {
    const r = retrieve({ query: c.query, cutoff: c.cutoff, issue: c.issue }, corpus, { method, k, params, strict, memory, includeCandidates: true });
    results.push({ case: c.id, method, strict, considered: r.considered, repairs: r.repairs.map((x) => ({ id: x.id, commit: x.commit, time: x.time, score: x.score })), rejected: r.rejected, retired: r.retired });
  }
  return results;
}

function main(argv) {
  if (argv[0] === "--probe-read" && argv.length === 2) {
    let readable = true;
    try { fs.readFileSync(argv[1]); } catch { readable = false; }
    console.log(JSON.stringify({ probe: path.basename(argv[1]), readable }));
    return 0;
  }
  if (argv.length) { console.error(`unknown argument ${argv[0]}`); return 2; }
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify({ schema: "intel.replay-retrieval/2", case: input.case.id, results: runCase(input) }) + "\n");
  return 0;
}
// Run only as a program, not when the evaluator imports runCase.
if (process.argv[1] && path.basename(process.argv[1]) === "run-retrieval.mjs") process.exitCode = main(process.argv.slice(2));
