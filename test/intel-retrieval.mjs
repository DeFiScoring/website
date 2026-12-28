/* Hybrid retrieval with file and line provenance (INT-036, #1104).
 * A synthetic corpus (test/fixtures/intel-retrieval/corpus.json) and
 * held-out tasks kept under heldout/, which INT-035 never indexes. Offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-retrieval.mjs
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { memorySnapshot, makeScope } from "../tools/intel/code/snapshot.mjs";
import { build, update, chunks } from "../tools/intel/code/index.mjs";
import { createRetriever, evaluate, verifyCitation, tokens, hashedNgramEmbedder, rightsByPrefix, rightsFromLedger, revocationList, DENY_ALL, MODES, SCHEMA } from "../tools/intel/code/retrieve.mjs";
import { searchReleased } from "../tools/intel/code/released.mjs";
import { pinnedSnapshot } from "../tools/intel/code/repo-index.mjs";
import { openStore } from "../tools/intel/code/store.mjs";
import { main as cli } from "../tools/intel/code/cli.mjs";
import * as X from "../tools/intel/lib/crosswalk.js";
import * as L from "../tools/intel/lib/rights.js";
import * as A from "../tools/intel/lib/admission.mjs";
import * as G from "../tools/intel/lib/reviewer-authz.mjs";
import * as M from "../tools/intel/lib/release-manifest.mjs";
import * as P from "../tools/intel/lib/release-publish.mjs";
import * as V from "../tools/intel/lib/revocation.mjs";
import { createSyncClient, memoryTransport, PATHS } from "../tools/intel/lib/sync-client.mjs";
import { generateSigningKeyPair } from "../tools/intel/lib/signature.js";
import { assembleContext, citedLinesHoldAt } from "../tools/intel/lib/context.js";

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

// ---------------- the real ledger, admission, release and revocation ----------------
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-retrieval-"));
  const repo = path.join(tmp, "repo"), REPO = "synthetic/example";
  const git = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  const write = (p, s) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), s); };
  const commit = (m) => { git("add", "-A"); git("commit", "-q", "-m", m); return git("rev-parse", "HEAD"); };
  const FEE = "// Fees.\nexport function protocolFee(amount) {\n  return amount * 0.003;\n}\n";
  const CRLF = "export function windowsFee(amount) {\r\n  return amount * 0.004;\r\n}\r\n";
  const RATE = "export function rateLimit(calls) {\n  return calls > 60;\n}\n";
  fs.mkdirSync(repo); git("init", "-q");
  write("src/fee.js", FEE); write("src/crlf.js", CRLF); write("src/rate.js", RATE); write("src/other.js", "export const feeNote = 'fee';\n");
  const c0 = commit("c0");
  write("src/fee.js", FEE.replace("0.003", "0.005")); write("src/rate.js", "// Moved down one line.\n" + RATE);
  const c1 = commit("c1");
  const at = (c) => { const snapshot = pinnedSnapshot(repo, c); return { snapshot, index: build(snapshot), commit: c }; };
  const old = at(c0), head = at(c1);

  // Times are around now, because the command line uses the real clock.
  const NOW = Date.now(), HOUR = 3600e3, iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
  const xw = X.createStore(), ledger = L.createLedger(), steward = { authorize: (who) => who === "steward" };
  const own = (kind, system, uri) => X.ingest(xw, { kind, agent_id: "indexer", agent_ref: `${system}:${uri}`, source: { system, uri }, source_revision: c0, content_digest: "sha256:" + createHash("sha256").update(uri).digest("hex"), observed_at: iso(NOW - 48 * HOUR) }).canonical_id;
  const grant = (subject) => { for (const use of ["storage", "indexing", "rag"]) { const g = L.recordRight(ledger, xw, { subject, use, state: "granted", source: "internal_authored", licence_ref: "synthetic-1", grantor: "owner", valid_from: iso(NOW - 40 * HOUR), recorded_by: "steward", recorded_at: iso(NOW - 40 * HOUR) }, steward); if (!g.ok) throw new Error(JSON.stringify(g)); } };
  const fileId = Object.fromEntries(["src/fee.js", "src/crlf.js", "src/rate.js"].map((p) => [p, own("resource", "git", `repo://${REPO}/${p}`)]));
  Object.values(fileId).forEach(grant);
  const rights = rightsFromLedger(ledger, xw, { repository: REPO });

  // --- source retrieval under the INT-023 ledger, and the same question later
  const ask = (o) => createRetriever({ index: o.index, rights }).search("fee amount rate", { commit: o.commit, k: 20 });
  const first = JSON.stringify(ask(old));
  check("ledger: only files with recorded storage, indexing and rag rights are retrieved; an unknown file is denied", eq([...new Set(JSON.parse(first).hits.map((h) => h.path))].sort(), Object.keys(fileId).sort()) && createRetriever({ index: old.index, rights }).excluded.rights > 0);
  check("ledger: another repository's rights do not apply, and a malformed repository name is refused", createRetriever({ index: old.index, rights: rightsFromLedger(ledger, xw, { repository: "synthetic/other" }) }).size === 0 && throws(() => rightsFromLedger(ledger, xw, { repository: "no-owner" }), "bad_repository"));
  check("history: the answer at the old commit is the old text, and head gives the new one", JSON.parse(first).hits.some((h) => h.text.includes("0.003")) && !JSON.parse(first).hits.some((h) => h.text.includes("0.005")) && ask(head).hits.some((h) => h.text.includes("0.005")) && !JSON.stringify(ask(head)).includes("0.003"));
  check("history: asked again from a new index of the old commit, the bytes are the same", JSON.stringify(ask(at(c0))) === first);
  check("result: names what it depends on, and says that no revocation list was given", eq(JSON.parse(first).basis.extractor, old.index.extractor) && /^[0-9a-f]{64}$/.test(JSON.parse(first).basis.index_sha256) && JSON.parse(first).basis.policy_sha256 === old.snapshot.policy_sha256 && JSON.parse(first).revocation_checked === false && createRetriever({ index: old.index, rights, revoked: revocationList() }).search("fee", { commit: c0 }).revocation_checked === true);
  const live = createRetriever({ index: old.index, rights });

  // --- admission, review, signed release, sync: the real modules
  const store = new Map(), put = async (b) => { const d = await M.sha256Digest(b); store.set(d, b); return d; }, getObject = async (d) => store.get(d) ?? null;
  const evBytes = new TextEncoder().encode("expected 0.003"), ev = await put(evBytes), cite = [{ kind: "ci-test-result", digest: ev }];
  const json = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
  const who = (id, roles) => ({ id, roles, granted_by: "owner-designate", granted_at: iso(NOW - 48 * HOUR), expires_at: iso(NOW + 480 * HOUR) });
  const authorizeDecision = G.reviewerGate(json("tools/intel/contracts/reviewer-authz.v1.json"), { version: 1, grants: [who("eng-1", ["engineering-reviewer"]), who("rev-1", ["revocation-reviewer"])] },
    { identities: json("tools/intel/contracts/identities.v1.json"), environment: "intel-local", credentialFor: () => ({ name: "INTEL_REVIEWER_TOKEN", key_id: "rev-key", issued_at: iso(NOW - 26 * HOUR) }), audit: G.createAuthzAudit() });
  const rightsPermit = (subject, uses, t) => L.permits(ledger, xw, subject.id, uses, t);
  const adm = A.createAdmission(), items = new Map();
  let tick = NOW - 24 * HOUR;
  const run = (cmd) => { const x = A.apply(adm, { at: iso(tick += 1000), ...cmd }, { evidenceCollected: (list) => ({ collected: list.every((e) => store.has(e.digest)) }), resolveIdentity: (s) => X.resolve(xw, s.id), rightsPermit, authorizeDecision }); if (!x.ok) throw new Error(`${cmd.command}: ${x.reason}`); return x; };
  const lines = (s, a, b) => s.split("\n").slice(a - 1, b).join("\n");
  const admit = async (name, title, data, depends_on = []) => {
    const id = own("knowledge", "synthetic", `kb://${name}`); grant(id);
    const digest = await put(P.candidateBytes({ record_id: id, kind: "repair-pattern", title, data, depends_on }));
    const PROC = { role: "processor", id: "intel-processor" }, ENG = { role: "reviewer", id: "eng-1" };
    const item_id = run({ command: "submit", actor: PROC, submission: { contract: A.ADMISSION_CONTRACT, subject: { kind: "repair-pattern", id, digest, data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "collector", id: "gha-collector" }, evidence: [], reviewer_must_not_be: [] } }).entry.item_id;
    run({ command: "promote", item_id, actor: PROC, evidence: cite });
    run({ command: "open_review", item_id, actor: ENG });
    run({ command: "approve", item_id, actor: ENG, evidence: cite, digest, rationale: "Checked against the source." });
    items.set(id, item_id);
    return id;
  };
  const span = (p, a, b, text) => ({ path: p, commit: c0, line_start: a, line_end: b, text });
  const fee = await admit("fee", "Protocol fee rule", span("src/fee.js", 2, 4, lines(FEE, 2, 4)));
  const crlf = await admit("crlf", "Windows fee rule", span("src/crlf.js", 1, 3, lines(CRLF.replaceAll("\r\n", "\n"), 1, 3)));
  const rate = await admit("rate", "Rate limit builds on the fee", span("src/rate.js", 1, 3, lines(RATE, 1, 3)), [fee]);
  const wrong = await admit("wrong", "Fee lines that were never there", span("src/fee.js", 2, 4, "return amount * 0.9;\n\n"));
  const note = await admit("note", "Fee note without a source", { cause: "synthetic fee" });
  // Its text is a whole file, and it names no lines: that is not a line citation.
  const whole = await admit("whole", "Whole fee file", { path: "src/fee.js", commit: c0, text: FEE });

  const kp = await generateSigningKeyPair(), KEY = "release-test", CHANNEL = "intel-knowledge", signer = { keyId: KEY, privateKey: kp.privateKey };
  const pub = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: typeof kp.public_key === "string" ? kp.public_key : kp.public_key.x }, { name: "Ed25519" }, false, ["verify"]);
  const keyring = { [KEY]: { identity: "release", public_key: kp.public_key, not_before: iso(NOW - 48 * HOUR), not_after: iso(NOW + 480 * HOUR), status: "active" } };
  const channel = new Map(), clock = { now: NOW };
  let prev = null, notice = null;
  const announce = async (t, addRecords = [], records = []) => { const n = V.buildNotice({ previous: notice, previousSha: notice && await V.noticeSha(notice), channel: CHANNEL, issuedAt: iso(t), ttlS: 86400, addRecords, records }); notice = n; channel.set(PATHS.revocation, await V.signNotice(n, signer)); };
  const publish = async (generation, t, ids) => {
    const b = await M.buildManifest({ admission: adm, items: ids.map((id) => ({ item_id: items.get(id), media_type: "application/json" })), generation, previous: prev?.link ?? null, created_at: iso(t), expires_at: iso(t + 240 * HOUR) }, { rightsPermit, getObject });
    if (!b.ok) throw new Error("build: " + b.reason + JSON.stringify(b.excluded));
    const p = await P.publishChannel({ release: await M.signManifest(b.manifest, signer), verify: { trustedKeys: { [KEY]: { publicKey: pub } }, current: prev?.link ?? null }, log: adm.log, getObject, rightsPermit, channel: { name: CHANNEL, previous: prev?.channel ?? null }, notice, evidence: new Map([[ev, { bytes: evBytes, trust: "trusted" }]]), signer, now: iso(t) });
    if (!p.ok) throw new Error("publish: " + JSON.stringify(p));
    prev = { link: { generation, manifest_digest: await M.manifestDigest(b.manifest), manifest: b.manifest }, channel: { generation, manifest_sha256: p.manifest_sha256 } };
    for (const [k, v] of p.files) channel.set(k, v);
    return p;
  };
  const dir = path.join(tmp, "client");
  const clientAt = (over = {}) => createSyncClient({ root: dir, keyring, channel: CHANNEL, transport: memoryTransport(channel), now: () => clock.now, revocation: V.revocationHooks({ keyring, channel: CHANNEL, root: dir }), ...over });
  const client = clientAt();
  const T1 = NOW - 10 * HOUR; clock.now = T1 + 60e3;
  await announce(T1);
  const p1 = await publish(1, T1, [fee, crlf, rate, wrong, note, whole]);
  const synced = await client.sync();
  const q = "protocol fee amount rate", released = (o, more = {}) => searchReleased(q, { client, rights, k: 10, ...o, ...more });
  const g1 = await released(old), ids = (x) => (x.hits ?? []).map((h) => h.record_id).sort();
  check("released: signed, admitted records are retrieved with file, lines, commit, blob, admission and release", synced.ok && g1.ok && eq(ids(g1), [fee, crlf, rate].sort()) && g1.hits.every((h) => verifyCitation(h, old.snapshot).ok && h.commit === c0 && /^cnd_/.test(h.admission.candidate_id) && /^sha256:/.test(h.object_digest)) && eq(g1.release, { generation: 1, manifest_sha256: p1.manifest_sha256 }) && g1.revocation_checked === true, g1);
  check("released: a record whose lines are not that text, or that names no lines, is left out and counted", eq(g1.excluded, { no_passage: 2, revision: 1, revoked: 0, rights: 0, heldout: 0 }), g1.excluded);
  check("released: line endings may differ, and the citation still covers the file's own bytes", g1.hits.find((h) => h.record_id === crlf).text.includes("\r\n"));
  const g1head = await released(head);
  check("released: at a commit where the passage was edited or moved, the record is gone", eq(ids(g1head), [crlf]) && g1head.excluded.revision === 3, g1head.excluded);
  check("released: without rights nothing is retrieved", (await released(old, { rights: undefined })).hits.length === 0);
  check("released: a client without revocation checks, and one with nothing synced, answer nothing", (await released(old, { client: clientAt({ revocation: null }) })).reason === "stale" && (await released(old, { client: clientAt({ root: path.join(tmp, "empty") }) })).ok === false);
  {
    const generation = (await client.contextGeneration()).generation;
    const ctx = assembleContext({ query: q, hits: g1.hits, generation, budget_tokens: 4000, rights: (rec, use) => rights(rec.record_id, use, iso(clock.now)).permitted, compatible: citedLinesHoldAt(old.snapshot) });
    check("released: every hit goes into INT-052 context, with the same lines cited", ctx.ok && ctx.excluded.length === 0 && eq(ctx.citations.map((c) => [c.record_id, c.path, c.line_start, c.line_end]), [...g1.hits].sort((a, b) => b.score - a.score || (a.record_id < b.record_id ? -1 : 1)).map((h) => [h.record_id, h.path, h.start_line, h.end_line])), ctx.excluded ?? ctx);
  }

  // --- a later release, then a revocation made in admission
  const T2 = NOW - 5 * HOUR; clock.now = T2 + 60e3;
  const extra = await admit("extra", "Another fee record", span("src/other.js", 1, 1, "export const feeNote = 'fee';"));
  await announce(T2);
  const p2 = await publish(2, T2, [fee, crlf, rate, extra]);
  await client.sync();
  const pin = { release: { generation: 1, manifest_sha256: p1.manifest_sha256 } };
  check("released: the active release is asked by default", ids(await released(old)).includes(extra) && (await released(old)).release.generation === 2);
  check("released history: the same query, commit and release give the same bytes after a newer release", JSON.stringify(await released(old, pin)) === JSON.stringify(g1));
  check("released history: a release the client does not hold is refused, not replaced", (await released(old, { release: { generation: 1, manifest_sha256: "0".repeat(64) } })).reason === "release_not_held");
  {
    let calls = 0;
    const raced = { ...client, loadState: () => (calls++ ? { ok: true, state: { active: null, retained: [] } } : client.loadState()) };
    check("released: a release revoked while it is being read gives no answer", (await released(old, { ...pin, client: raced })).reason === "release_not_held");
  }
  run({ command: "revoke", item_id: items.get(fee), actor: { role: "reviewer", id: "rev-1" }, rationale: "The rule was wrong." });
  const T3 = NOW - 1 * HOUR; clock.now = T3 + 60e3;
  await announce(T3, P.revocationsFor({ log: adm.log, published: p2.records }).revoke, p2.records.map((x) => x.record));
  await client.sync();
  const after = await released(old, pin);
  check("released history: a revocation made since removes the record, and what builds on it, from the old release too", eq(ids(after), [crlf]) && after.excluded.revoked === 2 && !JSON.stringify(after).includes("0.003"), after);
  check("released: and from the active release", eq(ids(await released(old)), [crlf, extra].sort()));

  // --- rights withdrawn in the ledger
  const fixed = iso(NOW), before = rights("code:src/fee.js", "rag", fixed).permitted;
  L.revoke(ledger, xw, { subject: fileId["src/fee.js"], reason: "synthetic", revoked_by: "steward", at: iso(NOW - 30 * 60e3) }, steward);
  check("ledger: the same question at the same time sees a revocation recorded in between", before === true && rights("code:src/fee.js", "rag", fixed).permitted === false);
  const fileHits = (x) => x.hits.map((h) => h.path);
  check("ledger: a right revoked since then removes the file from the old commit's answer, also in a retriever built before", !fileHits(ask(old)).includes("src/fee.js") && fileHits(ask(old)).includes("src/crlf.js") && !fileHits(live.search("fee amount rate", { commit: c0, k: 20 })).includes("src/fee.js"));
  L.revoke(ledger, xw, { subject: crlf, reason: "synthetic", revoked_by: "steward", at: iso(NOW - 30 * 60e3) }, steward);
  check("ledger: a right revoked on a released record removes it at once, before any notice", !ids(await released(old)).includes(crlf));

  // --- the command, on the same files
  const file = (n, v) => { const f = path.join(tmp, n); fs.writeFileSync(f, JSON.stringify(v)); return f; };
  const rightsFile = file("rights.json", { crosswalk: xw.log, rights: ledger.log }), keyFile = file("keyring.json", keyring), st = path.join(tmp, "store"), said = [];
  const search = (...a) => cli(["search", "--store", st, "--repo", repo, "--repository", REPO, ...a], { out: (s) => said.push(s) });
  cli(["index", "--store", st, "--repo", repo], { out: () => {} });
  const code = await search("--rights", rightsFile, "--commit", c0, "--k", "20", "fee", "amount", "rate");
  check("cli: search answers at an older commit, as the library does, and leaves the published revision alone", code === 0 && said[0] === JSON.stringify({ ok: true, ...ask(old) }) && openStore(st).current().commit === c1 && openStore(st).load(c0) !== null, said[0]?.slice(0, 400));
  await search("--rights", rightsFile, "--commit", c0, "--k", "20", "fee", "amount", "rate");
  check("cli: the stored revision gives the same bytes", said[1] === said[0]);
  const refusal = async (...a) => { try { await search(...a); return null; } catch (e) { return e.message; } };
  check("cli: no rights file, a wrong one, or a repository that is not named is refused", await refusal("fee") === "rights_required" && await refusal("--rights", keyFile, "fee") === "bad_rights_file" && await (async () => { try { await cli(["search", "--store", st, "--repo", repo, "--rights", rightsFile, "fee"]); } catch (e) { return e.message; } })() === "bad_repository");
  const rel = ["--rights", rightsFile, "--release", dir, "--keyring", keyFile, "--channel", CHANNEL, "--commit", c0];
  const c2 = await search(...rel, "fee"), out2 = JSON.parse(said.at(-1));
  check("cli: --release searches the admitted records of a synced client", c2 === 0 && eq(ids(out2), [extra]) && out2.release.generation === 2, out2);
  check("cli: --generation asks a held release; one that is not held is refused", await search(...rel, "--generation", "1", "fee") === 0 && JSON.parse(said.at(-1)).release.generation === 1 && await search(...rel, "--generation", "7", "fee") === 1 && JSON.parse(said.at(-1)).reason === "release_not_held" && await refusal(...rel.map((x) => (x === dir ? dir + "-none" : x)), "fee") === "no_release_directory");

  clock.now = NOW + 30 * HOUR;
  check("released: once the notice is stale nothing is answered, an old release included", (await released(old)).reason === "stale" && (await released(old, pin)).reason === "stale");
  fs.rmSync(tmp, { recursive: true, force: true });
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
  check("doc names every refusal and citation failure", ["revision_mismatch", "bad_query", "bad_modes", "wrong_commit", "missing_file", "blob_mismatch", "line_range", "digest_mismatch", "text_mismatch", "release_not_held", "rights_required", "bad_rights_file", "bad_repository", "no_release_directory", "citation_failed"].every((r) => doc.includes("`" + r + "`")));
  check("doc states the embedder is not a learned model", /not a learned model/i.test(doc));
  const hy = report["lexical+semantic+graph@5"];
  check("doc reports the measured hybrid recall@5 and MRR", doc.includes(String(hy.recall_at_k)) && doc.includes(String(hy.mrr)));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-retrieval checks passed`);
process.exit(nfail ? 1 : 0);
