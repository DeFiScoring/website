/* Hybrid retrieval with file and line provenance (INT-036, #1104).
 * A synthetic corpus (test/fixtures/intel-retrieval/corpus.json) and
 * held-out tasks kept under heldout/, which INT-035 never indexes. Offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-retrieval.mjs
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { memorySnapshot, makeScope } from "../tools/intel/code/snapshot.mjs";
import { build, update, chunks } from "../tools/intel/code/index.mjs";
import { createRetriever, evaluate, verifyCitation, tokens, hashedNgramEmbedder, rightsByPrefix, revocationList, DENY_ALL, MODES, SCHEMA } from "../tools/intel/code/retrieve.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throws = (f, msg) => { try { f(); return false; } catch (e) { return String(e.message).startsWith(msg); } };
const fx = (p) => path.join(root, "test/fixtures/intel-retrieval", p);

const CORPUS = JSON.parse(fs.readFileSync(fx("corpus.json"), "utf8")).files;
const HELD_TEXT = fs.readFileSync(fx("heldout/tasks.json"), "utf8");
const HELD = JSON.parse(HELD_TEXT);
const scope = makeScope();
const ALL = rightsByPrefix([{ prefix: "", uses: ["rag"] }]);

// ---------------- held-out isolation ----------------
// The snapshot is offered the tasks file too, at its real path: the scope must drop it.
const offered = { ...CORPUS, "test/fixtures/intel-retrieval/heldout/tasks.json": HELD_TEXT };
const snap = memorySnapshot("syn-r1", offered, scope);
const index = build(snap);
check("held-out: the tasks file is offered to the snapshot and excluded by scope", !snap.paths().some((p) => p.includes("heldout")) && snap.paths().length === Object.keys(CORPUS).length);
check("held-out: the canary appears in no chunk", !chunks(index).some((c) => c.text.includes(HELD.canary)));
check("held-out: no task query appears verbatim in the corpus", HELD.tasks.every((t) => !Object.values(CORPUS).some((s) => s.includes(t.query))));
check("held-out: every expected snippet occurs exactly once in its file", HELD.tasks.every((t) => t.expected.every((e) => CORPUS[e.path].split("\n").filter((l) => l.includes(e.contains)).length === 1)));
const lineOf = (p, s) => CORPUS[p].split("\n").findIndex((l) => l.includes(s)) + 1;
const TASKS = HELD.tasks.map((t) => ({ id: t.id, query: t.query, expected: t.expected.map((e) => ({ path: e.path, line: lineOf(e.path, e.contains) })) }));

// ---------------- tokens and embedder ----------------
check("tokens: identifiers split at camelCase and _, whole identifier kept", eq(tokens("computeProtocolFee max_fee_bps"), ["compute", "protocol", "fee", "computeprotocolfee", "max", "fee", "bps", "max_fee_bps"]));
check("tokens: stop words and single characters dropped", eq(tokens("return the a x of fee"), ["fee"]));
{
  const e = hashedNgramEmbedder();
  const v = e.embed("token bucket refill"), w = e.embed("token bucket refill");
  check("embedder: deterministic, unit length, declared not learned", eq([...v], [...w]) && Math.abs(Math.hypot(...v) - 1) < 1e-9 && e.learned === false && e.name === "hashed-ngram");
}

// ---------------- rights: default deny ----------------
{
  const r = createRetriever({ index });
  check("rights: no adapter means nothing is retrievable (default deny)", r.size === 0 && r.excluded.rights === chunks(index).length && r.search("fee", { commit: index.commit }).hits.length === 0);
  const half = createRetriever({ index, rights: (ref) => ({ permitted: ref === "code:src/fees/fee-calculator.js" ? "yes" : false }) });
  check("rights: only permitted === true admits a chunk", half.size === 0);
  const denied = createRetriever({ index, rights: rightsByPrefix([{ prefix: "src/", uses: ["rag"] }, { prefix: "docs/", uses: ["indexing"] }]) });
  check("rights: a grant for another use does not permit rag", !denied.search("oracle heartbeat stale documentation", { commit: index.commit, k: 20 }).hits.some((h) => h.path.startsWith("docs/")));
  const lic = createRetriever({ index, rights: (ref, use) => ref.startsWith("code:src/licensed/") ? { permitted: false, reason: "denied" } : ALL(ref, use) });
  const probe = HELD.probes.rights_denied;
  check("rights: a denied file is never returned, in any mode", MODES.every((m) => !lic.search(probe.query + " vendorCurve", { commit: index.commit, k: 50, modes: [m] }).hits.some((h) => h.path === probe.path)) && lic.excluded.rights > 0);
  check("rights: a denied file contributes nothing (a query only it matches finds nothing lexically)", lic.search("vendorCurve sigmoid", { commit: index.commit, modes: ["lexical"] }).hits.length === 0);
}

// ---------------- revocation ----------------
{
  const probe = HELD.probes.revoked;
  const open = createRetriever({ index, rights: ALL });
  check("revocation probe: before revocation the legacy formula is found", open.search(probe.query, { commit: index.commit }).hits[0]?.path === probe.path);
  const rv = createRetriever({ index, rights: ALL, revoked: revocationList({ paths: [probe.path] }) });
  check("revocation: revoked content is excluded in every mode", MODES.every((m) => !rv.search(probe.query + " legacyScore", { commit: index.commit, k: 50, modes: [m] }).hits.some((h) => h.path === probe.path)) && rv.excluded.revoked > 0);
  const live = new Set();
  const late = createRetriever({ index, rights: ALL, revoked: (c) => live.has(c.digest) });
  const before = late.search(probe.query, { commit: index.commit }).hits[0];
  live.add(before.digest);
  check("revocation: a revocation recorded after the retriever was built applies to the next search", !late.search(probe.query, { commit: index.commit, k: 50 }).hits.some((h) => h.digest === before.digest));
  const byBlob = createRetriever({ index, rights: ALL, revoked: revocationList({ blobs: [snap.blob("src/export/csv.js")] }) });
  check("revocation: by blob id removes every chunk of that file version", !byBlob.search("csvCell escape", { commit: index.commit, k: 50 }).hits.some((h) => h.path === "src/export/csv.js"));
}

{
  const END = "2027-01-01T00:00:00Z", until = (ref, use, at) => ({ permitted: use === "rag" && at < END });
  const r = createRetriever({ index, rights: until, at: "2026-12-31T00:00:00Z" }), q = HELD.probes.revoked.query;
  check("rights: a right that ends after the retriever was built stops the next search", r.search(q, { commit: index.commit }).hits.length > 0 && r.search(q, { commit: index.commit, at: "2027-01-02T00:00:00Z" }).hits.length === 0);
  const asked = [];
  createRetriever({ index, rights: (ref, use, at) => { asked.push(at); return { permitted: true }; } }).search(q, { commit: index.commit });
  check("rights: without a fixed time every check gets the current time", asked.length > index.edges.length && asked.every((t) => Math.abs(Date.parse(t) - Date.now()) < 60_000));
}
// ---------------- revision filter ----------------
{
  const r = createRetriever({ index, rights: ALL });
  check("revision: a search for another commit is refused", throws(() => r.search("fee", { commit: "syn-other" }), "revision_mismatch") && throws(() => r.search("fee", {}), "revision_mismatch"));
  const next = { ...CORPUS }; delete next["src/risk/var.js"];
  const i2 = update(index, memorySnapshot("syn-r2", next, scope));
  const r2 = createRetriever({ index: i2, rights: ALL });
  check("revision: a deleted symbol cannot be retrieved from the new revision", !r2.search("historicalVaR value at risk", { commit: "syn-r2", k: 50 }).hits.some((h) => h.path === "src/risk/var.js" || /historicalVaR/.test(h.text)));
  check("revision: the old retriever refuses the new commit", throws(() => r.search("fee", { commit: "syn-r2" }), "revision_mismatch"));
  check("input: empty, oversized query and unknown modes refused", throws(() => r.search(" ", { commit: index.commit }), "bad_query") && throws(() => r.search("x".repeat(2001), { commit: index.commit }), "bad_query") && throws(() => r.search("fee", { commit: index.commit, modes: ["vector"] }), "bad_modes"));
}

// ---------------- provenance and graph ----------------
{
  const r = createRetriever({ index, rights: ALL });
  const res = r.search("value at risk percentile", { commit: index.commit, k: 8 });
  check("result: schema, commit and hits with path, lines, commit, blob, digest", res.schema === SCHEMA && res.commit === index.commit && res.hits.length === 8 && res.hits.every((h) => h.path && h.start_line >= 1 && h.end_line >= h.start_line && h.commit === index.commit && /^[0-9a-f]{40}$/.test(h.blob) && /^[0-9a-f]{64}$/.test(h.digest)));
  check("citation: every hit re-verifies against the snapshot of its commit", res.hits.every((h) => verifyCitation(h, snap).ok));
  const h = res.hits[0];
  const tamperedText = CORPUS[h.path];
  const tamperedAt = tamperedText.indexOf("\n");
  const tampered = memorySnapshot("syn-r1", { ...CORPUS, [h.path]: tamperedText.slice(0, tamperedAt + 1) + "// inserted\n" + tamperedText.slice(tamperedAt + 1) }, scope);
  {
    // The digest of a whole file, cited with no usable lines, is not a line citation.
    const whole = { path: h.path, commit: h.commit, blob: h.blob, digest: createHash("sha256").update(snap.read(h.path)).digest("hex") };
    check("citation: lines must be whole numbers", [whole, { ...whole, start_line: null, end_line: null }, { ...h, start_line: String(h.start_line) }, { ...h, end_line: h.end_line + 0.5 }, { ...h, start_line: NaN }].every((x) => verifyCitation(x, snap).reason === "line_range"));
  }
  {
    const lines = snap.read(h.path).split("\n"), cite = (a, b) => ({ path: h.path, commit: h.commit, blob: h.blob, start_line: a, end_line: b, digest: createHash("sha256").update(lines.slice(a - 1, b).join("\n")).digest("hex") });
    check("citation: one line and the last line can be cited; one past the end, or backwards, cannot", verifyCitation(cite(1, 1), snap).ok === true && verifyCitation(cite(lines.length, lines.length), snap).ok === true && [cite(1, lines.length + 1), cite(2, 1), cite(0, 1)].every((x) => { const v = verifyCitation(x, snap); return v.ok === false && v.reason === "line_range"; }));
  }
  check("citation: a changed file fails verification (blob)", verifyCitation(h, tampered).reason === "blob_mismatch");
  check("citation: a text that is not the cited lines fails", verifyCitation(h, snap).ok && verifyCitation({ ...h, text: h.text + "x" }, snap).reason === "text_mismatch");
  check("citation: a wrong commit, a wrong range and a wrong digest fail", verifyCitation(h, memorySnapshot("syn-x", CORPUS, scope)).reason === "wrong_commit" && verifyCitation({ ...h, end_line: 9999 }, snap).reason === "line_range" && verifyCitation({ ...h, digest: "0".repeat(64) }, snap).reason === "digest_mismatch");
  const g = r.search("where is percentile defined", { commit: index.commit, k: 10, modes: ["graph"] });
  check("graph: a chunk defining a named symbol is returned", g.hits.some((x) => x.symbol === "percentile" && x.path === "src/util/math.js"));
  {
    // Documents with headings that carry the query's words, sorted before the code.
    const flood = { ...CORPUS, "AAA.md": Array.from({ length: 60 }, (_, i) => `# percentile\nzz ${i}`).join("\n") + "\n", "AAB.md": "# where\nzz\n# is\nzz\n# defined\nzz\n",
      "AAC.js": Array.from({ length: 60 }, (_, i) => `function percentile() { return ${i}; }`).join("\n") + "\n" };
    const ix = build(memorySnapshot("syn-flood", flood, scope));
    const hits = createRetriever({ index: ix, rights: ALL }).search("where is percentile defined", { commit: ix.commit, k: 50, modes: ["graph"] }).hits;
    check("graph: headings do not count as definitions, and one file cannot fill the list", hits.some((x) => x.path === "src/util/math.js" && x.ranks.graph <= 6)
      && !hits.some((x) => /^AA[AB]/.test(x.path) && x.score === hits[0].score) && hits.filter((x) => x.path === "AAC.js").length <= 5, hits.map((x) => [x.path, x.ranks.graph]).slice(0, 12));
  }
  const gn = r.search("historical value at risk from returns", { commit: index.commit, k: 20, modes: ["lexical", "graph"] });
  check("graph: expansion reaches the imported helper module", gn.hits.some((x) => x.path === "src/util/math.js" && x.ranks.graph));
  check("deterministic: the same search twice gives the same hits", eq(r.search("token bucket", { commit: index.commit }), r.search("token bucket", { commit: index.commit })));
}

// ---------------- held-out evaluation ----------------
const report = {};
{
  const r = createRetriever({ index, rights: ALL });
  const configs = [["lexical"], ["semantic"], ["graph"], ["lexical", "semantic"], ["lexical", "semantic", "graph"]];
  for (const modes of configs) for (const k of [1, 3, 5]) {
    const e = evaluate(r, TASKS, { snapshot: snap, k, modes });
    report[modes.join("+") + "@" + k] = e;
    console.log(`  eval ${modes.join("+").padEnd(23)} k=${k}  recall=${e.recall_at_k}  citation_accuracy=${e.citation_accuracy}  citation_precision=${e.citation_precision}  mrr=${e.mrr}  missed=${e.per_task.filter((p) => !p.found).map((p) => p.id).join(",") || "-"}`);
  }
  const hy = report["lexical+semantic+graph@5"];
  check(`eval: ${TASKS.length} held-out tasks report recall and citation accuracy for every configuration`, Object.values(report).every((e) => e.tasks === TASKS.length && typeof e.recall_at_k === "number" && typeof e.citation_accuracy === "number"));
  check("eval: every returned citation verifies (citation accuracy 1.0) in every configuration", Object.values(report).every((e) => e.citation_accuracy === 1));
  // Regression floors: the values measured when this suite was written, on
  // this synthetic corpus only. They are not a qualification of anything.
  check("eval floor: hybrid recall@5 >= 0.90", hy.recall_at_k >= 0.9, hy.recall_at_k);
  check("eval floor: hybrid recall@5 >= the best single mode", hy.recall_at_k >= Math.max(...["lexical", "semantic", "graph"].map((m) => report[m + "@5"].recall_at_k)));
  check("eval floor: hybrid MRR@5 >= 0.70", hy.mrr >= 0.7, hy.mrr);
  const rv = createRetriever({ index, rights: ALL, revoked: revocationList({ paths: ["src/export/csv.js"] }) });
  const e2 = evaluate(rv, TASKS, { snapshot: snap, k: 5 });
  check("eval: with csv.js revoked its tasks are not answered and no hit cites it", ["t02", "t17"].every((id) => !e2.per_task.find((p) => p.id === id).found) && e2.citation_accuracy === 1);
}

// ---------------- documentation ----------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/retrieval.md"), "utf8");
  check("doc names every refusal and citation failure", ["revision_mismatch", "bad_query", "bad_modes", "wrong_commit", "missing_file", "blob_mismatch", "line_range", "digest_mismatch", "text_mismatch"].every((r) => doc.includes("`" + r + "`")));
  check("doc states the embedder is not a learned model", /not a learned model/i.test(doc));
  const hy = report["lexical+semantic+graph@5"];
  check("doc reports the measured hybrid recall@5 and MRR", doc.includes(String(hy.recall_at_k)) && doc.includes(String(hy.mrr)));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-retrieval checks passed`);
process.exit(nfail ? 1 : 0);
