#!/usr/bin/env node
/* Disclosure for the held-out replay (INT-042, #1110): how many retrieved
 * records were not ancestors of the fixing commit.
 *
 *   node tools/intel/replay/disclose-ancestry.mjs
 *
 * The cutoff is the fixing commit's committer time, so a record can be
 * visible because it was committed earlier on another branch, without being
 * in the fix's own history. That record still existed before the fix, so it
 * is not leakage, but a developer on the fixing branch might not have had it
 * checked out. This prints the share for the system method, default and
 * strict mode. It needs the local git history (BASE..AUDITED) and reads the
 * answer key, so it is an evaluator-side tool; the retriever never runs it.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCase } from "./run-retrieval.mjs";
import { caseInput, loadRejected, ANSWER_KEY, PARAMS } from "./evaluate.mjs";
import { REPO_ROOT } from "./build-corpus.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const corpus = read(path.join(HERE, "data/corpus.json")), cases = read(path.join(HERE, "data/cases.json")).cases.filter((c) => c.split === "heldout");
const key = read(ANSWER_KEY), params = read(PARAMS).params, rejected = loadRejected();
const memo = new Map();
const isAncestor = (a, b) => {
  const k = a + b;
  if (!memo.has(k)) {
    const r = spawnSync("git", ["-C", REPO_ROOT, "merge-base", "--is-ancestor", a, b]);
    if (r.status !== 0 && r.status !== 1) throw new Error("git merge-base failed; is the history available?");
    memo.set(k, r.status === 0);
  }
  return memo.get(k);
};
const out = {};
for (const strict of [false, true]) {
  let total = 0, non = 0;
  for (const c of cases) {
    const r = runCase(caseInput(c, corpus, rejected, params)).find((x) => x.method === "system" && x.strict === strict);
    for (const x of r.repairs) { total++; if (!isAncestor(x.commit, key.cases[c.id].fix_commit)) non++; }
  }
  out[strict ? "system:strict" : "system"] = { retrieved: total, not_ancestors_of_fix: non, share: Math.round((non / Math.max(1, total)) * 1000) / 1000 };
}
console.log(JSON.stringify(out));
