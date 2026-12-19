#!/usr/bin/env node
/* Retrieval side of the held-out replay (INT-042, #1110).
 *
 *   node --permission --allow-fs-read=<allowed files> run-retrieval.mjs --split heldout|tune [--ids a,b]
 *   ... run-retrieval.mjs --probe-read <path>
 *
 * evaluate.mjs starts this file in a separate Node process under the
 * permission model. It may read the corpus, the cases, the parameters, the
 * rejected-solution records and its own code. It is not allowed to read the
 * answer key. It prints one JSON document with the ranked results for every
 * case, method and mode. --probe-read reports whether a path is readable, so
 * the evaluator can show that the answer key is not.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { retrieve, METHODS } from "./retrieve.mjs";
import { createMemory } from "../memory/negative-knowledge.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

function main(argv) {
  let split = "heldout", ids = null, probe = null, k = 10, paramsArg = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--split") split = argv[++i];
    else if (a === "--ids") ids = new Set(argv[++i].split(","));
    else if (a === "--probe-read") probe = argv[++i];
    else if (a === "--params") paramsArg = JSON.parse(argv[++i]);
    else { console.error(`unknown argument ${a}`); return 2; }
  }
  if (probe) {
    let readable = true;
    try { fs.readFileSync(probe); } catch { readable = false; }
    console.log(JSON.stringify({ probe: path.basename(probe), readable }));
    return 0;
  }
  const corpus = read(path.join(HERE, "data/corpus.json"));
  const cases = read(path.join(HERE, "data/cases.json")).cases.filter((c) => c.split === split && (!ids || ids.has(c.id)));
  const params = paramsArg || read(path.join(HERE, "params.json")).params;
  const memory = createMemory();
  const recDir = path.join(HERE, "../memory/rejected");
  for (const f of fs.readdirSync(recDir).filter((f) => f.endsWith(".json")).sort()) memory.add(read(path.join(recDir, f)));
  const results = [];
  for (const c of cases) for (const method of METHODS) for (const strict of [false, true]) {
    const r = retrieve({ query: c.query, cutoff: c.cutoff, issue: c.issue }, corpus, { method, k, params, strict, memory, includeCandidates: true });
    results.push({ case: c.id, method, strict, considered: r.considered, repairs: r.repairs.map((x) => ({ id: x.id, commit: x.commit, time: x.time, score: x.score })), rejected: r.rejected, retired: r.retired });
  }
  process.stdout.write(JSON.stringify({ schema: "intel.replay-retrieval/1", split, k, params, results }) + "\n");
  return 0;
}
process.exitCode = main(process.argv.slice(2));
