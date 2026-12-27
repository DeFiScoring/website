/* Knowledge decisions on the durable logs (INT-022 #1090, INT-023 #1091,
 * INT-025 #1093, INT-026 #1094): one item from its first observation to its
 * approval and revocation through the processor Worker's /review paths, on the
 * real intel migrations, with races, hostile requests and a damaged log.
 *
 * Synthetic people, tokens and items only. No network, no Cloudflare account.
 *   node --no-warnings test/intel-knowledge.mjs
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { stageEvidence } from "./lib/intel-evidence.mjs";
import { MemoryR2 } from "../tools/intel/lib/backup.js";
import worker from "../tools/intel/worker/index.js";
import { COMMANDS, OPEN_LIMIT, createKnowledge, loadGrants } from "../tools/intel/lib/knowledge.mjs";
import { loadExport, planImport } from "../tools/intel/lib/register.mjs";
import { loadLog, saveLogs } from "../tools/intel/lib/event-log.mjs";
import { ADMISSION_CONTRACT, admissionRecord, verifyAudit } from "../tools/intel/lib/admission.mjs";
import { pending } from "../tools/intel/lib/crosswalk.js";
import { permits } from "../tools/intel/lib/rights.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)?.slice(0, 700)}` : ""}`);
}
const sha = (s) => createHash("sha256").update(s).digest("hex"), dg = (s) => "sha256:" + sha(s);
const DAY = 86400_000, iso = (days, ms = false) => { const t = new Date(Date.now() + days * DAY).toISOString(); return ms ? t : t.slice(0, 19) + "Z"; };
const logs = [], realLog = console.log;
const quiet = async (fn) => { console.log = (l) => logs.push(String(l)); try { return await fn(); } finally { console.log = realLog; } };

const token = (id) => `synthetic-${id}-` + "t".repeat(24);
const PEOPLE = { "reviewer-a": ["engineering-reviewer"], "reviewer-b": ["revocation-reviewer"], "reviewer-f": ["financial-reviewer"], "steward-s": [], "submitter-p": ["engineering-reviewer"], "nobody-n": null };
const TOKENS = JSON.stringify(Object.fromEntries(Object.keys(PEOPLE).map((id) => [`key-${id}`, { reviewer: id, sha256: sha(token(id)), status: "active", not_before: iso(-1), not_after: iso(20) }])));
const grants = (over = {}) => ({ version: 1, grants: Object.entries(PEOPLE).filter(([, r]) => r).map(([id, roles]) => ({ id, roles, ...(id === "steward-s" ? { duties: ["rights-steward"] } : {}), granted_by: "owner-designate", granted_at: iso(-1), expires_at: iso(20), ...over[id] })) });

function system(over = {}) {
  const db = new D1(path.join(root, "tools/intel/infra/migrations"));
  for (const e of EV) stageEvidence(db.db, e);
  const env = { INTEL_DB: db, INTEL_QUARANTINE: new MemoryR2("q"), INTEL_EVIDENCE: new MemoryR2("e"), INTEL_PROCESSING: {}, INTEL_ENVIRONMENT: "intel-local", INTEL_INGEST_ENABLED: "0", INTEL_INGEST_STATE: "drain",
    INTEL_COLLECTOR_VERIFY_KEYS: "{}", INTEL_REVIEWER_TOKEN_HASHES: TOKENS, INTEL_REVIEWER_GRANTS: JSON.stringify(grants()), ...over };
  for (const e of EV) env.INTEL_EVIDENCE.map.set(`sha256/${e.digest.slice(7)}`, { bytes: new Uint8Array(1) });
  const k = createKnowledge({ db, registry: loadGrants(env.INTEL_REVIEWER_GRANTS), environment: "intel-local" });
  const send = async (p, who, body) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const r = await quiet(() => worker.fetch(new Request("https://engine.invalid/review/" + p, { method: "POST", body: text, headers: { "content-length": String(new TextEncoder().encode(text).length), ...(who ? { authorization: `Bearer ${token(who)}` } : {}) } }), env));
    return { status: r.status, body: await r.json(), code: null };
  };
  return { db, env, k, open: (who = "reviewer-a") => send("open", who, {}), raw: send,
    decide: async (who, body) => { const r = await send("decide", who, body); return { ...r, code: r.body.error?.code ?? (r.body.ok ? "ok" : "?") }; },
    rows: () => db.db.prepare("SELECT count(*) AS n FROM ei_event_log").get().n };
}
const observation = (n, o = {}) => ({ kind: "knowledge", agent_id: "intel-processor", agent_ref: `rp-${n}`, source: { system: "synthetic", uri: `kb://synthetic/${n}` }, source_revision: "r1", content_digest: dg(`content-${n}`), observed_at: iso(-0.5), ...o });
const EV = [{ kind: "ci-artifact", digest: dg("evidence-1") }];
/** An observed, submitted and promoted item. */
async function candidate(s, n = "1", submitter = "submitter-p") {
  const id = (await s.k.observe(observation(n))).canonical_id;
  const sub = await s.k.submit("intel-processor", { command: "submit", submission: { contract: ADMISSION_CONTRACT, subject: { kind: "repair-pattern", id, digest: dg(`content-${n}`), data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "processor", id: submitter }, evidence: [] } });
  const pro = await s.k.submit("intel-processor", { command: "promote", item_id: sub.item.item_id, evidence: EV });
  return { id, item_id: sub.item.item_id, digest: dg(`content-${n}`), ok: pro.ok };
}
const right = (id, use, o = {}) => ({ command: "record_right", subject: id, use, state: "granted", source: "internal_authored", licence_ref: "INTERNAL-SYN-1", grantor: "synthetic-owner", valid_from: iso(-0.4), ...o });
const approve = (c, o = {}) => ({ command: "approve", item_id: c.item_id, digest: c.digest, evidence: EV, rationale: "Evidence reproduced.", ...o });

console.log("one item, from observation to revocation");
{
  const s = system(), c = await candidate(s);
  check("the processor's steps are saved: identity, submission, promotion", c.ok && s.rows() >= 3);
  const o = await s.open();
  check("open: the item waits for a reviewer, with its digest and submitter", o.status === 200 && o.body.admission.total === 1 && o.body.admission.rows[0].digest === c.digest && o.body.admission.rows[0].submitter === "submitter-p" && o.body.held.total === 0, o);
  check("approve before the review is opened: refused", (await s.decide("reviewer-a", approve(c))).code === "illegal-transition");
  check("the submitter cannot open the review", (await s.decide("submitter-p", { command: "open_review", item_id: c.item_id })).code === "self-approval");
  check("a reviewer of another field cannot either", (await s.decide("reviewer-f", { command: "open_review", item_id: c.item_id })).code === "reviewer-not-authorized");
  check("a valid token without a grant decides nothing", (await s.decide("nobody-n", { command: "open_review", item_id: c.item_id })).code === "reviewer-not-authorized");
  const opened = await s.decide("reviewer-a", { command: "open_review", item_id: c.item_id });
  check("an authorized, independent reviewer opens it", opened.status === 200 && opened.body.item.reviewer === "reviewer-a", opened);
  check("no right recorded: approval refused", (await s.decide("reviewer-a", approve(c))).code === "rights-not-permitted");
  check("a reviewer cannot record a right", (await s.decide("reviewer-a", right(c.id, "rag"))).code === "not_authorized");
  for (const u of ["storage", "indexing", "rag"]) check(`the rights steward grants ${u}`, (await s.decide("steward-s", right(c.id, u))).code === "ok");
  check("the steward cannot approve", (await s.decide("steward-s", approve(c))).code === "reviewer-not-authorized");
  check("approval of another digest: refused", (await s.decide("reviewer-a", approve(c, { digest: dg("other") }))).code === "digest-mismatch");
  const row = () => ({ ...s.db.db.prepare("SELECT state, decided_at FROM ei_evidence").get() });
  check("refused approvals leave the evidence staged", row().state === "staged");
  const ok = await s.decide("reviewer-a", approve(c));
  check("approved", ok.status === 200 && ok.body.item.state === "approved", ok);
  check("the approval marks its evidence admitted, which keeps its source past the retention time", row().state === "admitted" && row().decided_at > 0, row());
  const st = await s.k.load(), log = st.adm.log;
  check("the stored log replays to an admitted record naming the reviewer", admissionRecord(st.adm, c.item_id).state === "admitted" && admissionRecord(st.adm, c.item_id).reviewer === "reviewer-a" && verifyAudit(log).ok);
  check("the refused attempts are in the audit too, with the authorization answers", log.filter((e) => e.outcome === "refused").length === 7 && st.audit.log.some((e) => e.reason === "unknown-reviewer") && st.audit.log.some((e) => e.reason === "out-of-scope"), log.map((e) => [e.command, e.reason]));
  check("times are the Worker's own", log.every((e) => Math.abs(Date.parse(e.at) - Date.now()) < 60000));
  const w = await s.decide("steward-s", { command: "revoke_right", subject: c.id, uses: ["rag"], reason: "licence withdrawn" });
  check("a revoked right returns what must be purged", w.status === 200 && w.body.plan.items[0].canonical_id === c.id, w);
  check("the approving role cannot revoke the item; the revocation reviewer can", (await s.decide("reviewer-a", { command: "revoke", item_id: c.item_id, rationale: "r" })).code === "reviewer-not-authorized" && (await s.decide("reviewer-b", { command: "revoke", item_id: c.item_id, rationale: "right withdrawn" })).code === "ok");
  check("a revoked item stays revoked", (await s.decide("reviewer-b", { command: "revoke", item_id: c.item_id, rationale: "again" })).code === "terminal-state" && admissionRecord((await s.k.load()).adm, c.item_id).state === "revoked");
}

console.log("evidence that was never collected");
{
  const s = system(), c = await candidate(s);
  await s.decide("reviewer-a", { command: "open_review", item_id: c.item_id });
  for (const use of ["storage", "indexing", "rag"]) await s.decide("steward-s", right(c.id, use));
  const refused = async (evidence) => (await s.decide("reviewer-a", approve(c, { evidence }))).code;
  check("an approval on a digest nobody collected is refused", await refused([{ kind: "ci-artifact", digest: dg("invented") }]) === "evidence-not-collected");
  check("so is one real digest beside an invented one", await refused([...EV, { kind: "ci-artifact", digest: dg("invented") }]) === "evidence-not-collected");
  check("so is a real digest under another kind", await refused([{ ...EV[0], kind: "test-result" }]) === "evidence-not-collected");
  stageEvidence(s.db.db, { kind: "ci-artifact", digest: dg("rejected") }, { state: "rejected", n: 2 });
  check("so is evidence that was rejected", await refused([{ kind: "ci-artifact", digest: dg("rejected") }]) === "evidence-not-collected");
  const more = { kind: "ci-artifact", digest: dg("more") }, key = `sha256/${EV[0].digest.slice(7)}`, kept = s.env.INTEL_EVIDENCE.map.get(key);
  stageEvidence(s.db.db, more, { n: 3 });
  check("so is a recorded one whose object is not in storage", await refused([...EV, more]) === "evidence-not-collected");
  s.env.INTEL_EVIDENCE.map.set(`sha256/${more.digest.slice(7)}`, { bytes: new Uint8Array(1) });
  check("an approval cannot leave out what the item was proposed with", await refused([more]) === "evidence-incomplete");
  s.env.INTEL_EVIDENCE.map.delete(key);
  check("nor rest on it once its object is lost", await refused(EV) === "evidence-not-collected");
  s.env.INTEL_EVIDENCE.map.set(key, kept);
  const id = (await s.k.observe(observation("2"))).canonical_id;
  const sub = await s.k.submit("intel-processor", { command: "submit", submission: { contract: ADMISSION_CONTRACT, subject: { kind: "repair-pattern", id, digest: dg("content-2"), data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "processor", id: "submitter-p" }, evidence: [] } });
  check("the processor cannot promote on it either", (await s.k.submit("intel-processor", { command: "promote", item_id: sub.item.item_id, evidence: [{ kind: "ci-artifact", digest: dg("invented") }] })).reason === "evidence-not-collected");
  // Rejected between the check and the save: the approval has to go with it.
  const batch = s.db.batch.bind(s.db);
  s.db.batch = (list) => { s.db.batch = batch; s.db.db.prepare("UPDATE ei_evidence SET state = 'rejected', decided_at = 2 WHERE artifact_digest = ?").run(EV[0].digest.slice(7)); return batch(list); };
  const raced = await s.k.decide({ id: "reviewer-a", key_id: "k1", issued_at: iso(-1) }, approve(c)).then((r) => r.ok, () => false);
  check("evidence rejected while the approval is saved: nothing is approved", raced === false && (await s.k.load()).adm.items.get(c.item_id).state === "review");
}

console.log("derived items");
{
  const s = system(), c = await candidate(s), child = (await s.k.observe(observation("child"))).canonical_id;
  const derive = (who) => s.decide(who, { command: "record_derivation", child, parents: [c.id] });
  for (const use of ["storage", "indexing", "rag"]) await s.decide("steward-s", right(child, use));
  const may = async () => { const { ledger, xw } = await s.k.load(); return permits(ledger, xw, child, ["rag"], iso(0)).permitted; };
  check("control: the item has its own rights", await may());
  check("a reviewer cannot record a derivation", (await derive("reviewer-a")).code === "not_authorized" && await may());
  check("the steward can, and the item then has no more rights than its parent", (await derive("steward-s")).status === 200 && !(await may()));
}

console.log("the collected evidence");
{
  const s = system(), c = await candidate(s);
  await s.decide("reviewer-a", { command: "open_review", item_id: c.item_id });
  for (const use of ["storage", "indexing", "rag"]) await s.decide("steward-s", right(c.id, use));
  check("control: the collected evidence is accepted", (await s.decide("reviewer-a", approve(c))).code === "ok");
}

console.log("identity questions");
{
  const s = system();
  const a = (await s.k.observe(observation("a"))).canonical_id;
  const dup = await s.k.observe(observation("b", { content_digest: dg("content-a") }));
  check("the same content from another source asks a question and merges nothing", dup.result === "pending_candidate" && dup.canonical_id !== a, dup);
  const q = (await s.open()).body.crosswalk;
  const id = q.rows[0].candidate_id;
  check("open lists it", q.total === 1);
  check("replaying the observation changes nothing", await (async () => { const n = s.rows(); await s.k.observe(observation("a")); return s.rows() === n; })());
  check("a steward without a reviewing role cannot merge", (await s.decide("steward-s", { command: "crosswalk", candidate_id: id, decision: "merge", survivor: a, reason: "same" })).code === "reviewer_not_authorized");
  check("a reviewer who only revokes cannot merge", (await s.decide("reviewer-b", { command: "crosswalk", candidate_id: id, decision: "merge", survivor: a, reason: "same" })).code === "reviewer_not_authorized");
  check("a reviewer merges", (await s.decide("reviewer-a", { command: "crosswalk", candidate_id: id, decision: "merge", survivor: a, reason: "same" })).code === "ok");
  check("the reviewer who merged cannot split it", (await s.decide("reviewer-a", { command: "crosswalk", candidate_id: id, decision: "split", reason: "wrong" })).code === "reviewer_is_merge_reviewer");
  check("a split without evidence is refused", (await s.decide("reviewer-f", { command: "crosswalk", candidate_id: id, decision: "split", reason: "they differ" })).code === "missing_evidence");
  const sp = await s.decide("reviewer-f", { command: "crosswalk", candidate_id: id, decision: "split", reason: "they differ", evidence: [dg("diff")] });
  check("another one splits it, and is told what to look at again", sp.status === 200 && sp.body.recheck.canonical_ids.length === 2, sp);
  check("open also lists merges that a split left without support", (await s.open()).body.crosswalk.unsupported_merges.length === 0);
}

console.log("decisions made at the same moment");
{
  // The right is revoked between the approval's read and its save.
  const s = system(), c = await candidate(s);
  await s.decide("reviewer-a", { command: "open_review", item_id: c.item_id });
  for (const u of ["storage", "indexing", "rag"]) await s.decide("steward-s", right(c.id, u));
  const real = s.db.batch.bind(s.db);
  let once = true;
  s.db.batch = async (q) => { if (once) { once = false; const w = await s.decide("steward-s", { command: "revoke_right", subject: c.id, uses: ["rag"], reason: "withdrawn" }); check("(the revocation is saved first)", w.code === "ok", w); } return real(q); };
  const n = await s.decide("reviewer-a", approve(c));
  check("an approval is not saved on a right revoked meanwhile: 409 conflict", n.status === 409 && n.code === "conflict", n);
  s.db.batch = real;
  check("nothing of it was kept, and deciding again meets the revocation", admissionRecord((await s.k.load()).adm, c.item_id).state === "review" && (await s.decide("reviewer-a", approve(c))).code === "rights-not-permitted");
  const many = await Promise.all(Array.from({ length: 6 }, () => s.decide("reviewer-a", { command: "reject", item_id: c.item_id, rationale: "no right" })));
  const applied = (await s.k.load()).adm.log.filter((e) => e.command === "reject" && e.outcome === "applied").length;
  // Two that are the same to the millisecond are one event, so both may truthfully hear "saved".
  check("six rejections at once: exactly one is applied", applied === 1 && many.some((r) => r.code === "ok") && many.every((r) => ["ok", "conflict", "terminal-state"].includes(r.code)), [applied, many.map((r) => r.code)]);
  check("and the logs still verify", verifyAudit((await s.k.load()).adm.log).ok);
}
{
  const s = system(), z = "0".repeat(64), h0 = { seq: 0, hash: z };
  const first = await saveLogs(s.db, { rights: { head: h0, log: [{ a: 1 }] }, crosswalk: { head: h0, log: [] } });
  check("saveLogs: a stream that did not move is only checked", first.rights.seq === 1 && first.crosswalk.seq === 0);
  check("saveLogs: a moved stream that was only read refuses the whole save", await saveLogs(s.db, { crosswalk: { head: h0, log: [{ b: 1 }] }, rights: { head: h0, log: [] } }) === null && (await loadLog(s.db, "crosswalk")).log.length === 0);
  check("saveLogs: a save whose answer was lost is recognised", (await saveLogs(s.db, { rights: { head: h0, log: [{ a: 1 }] }, crosswalk: { head: h0, log: [] } })).rights.hash === first.rights.hash);
  check("saveLogs: two streams, all or none", await saveLogs(s.db, { crosswalk: { head: h0, log: [{ b: 1 }] }, rights: { head: h0, log: [{ c: 1 }] } }) === null && s.rows() === 1);
  s.db.batch = async () => { throw new Error("d1 unavailable"); };
  check("saveLogs: a store failure is an error, not a conflict", await saveLogs(s.db, { crosswalk: { head: h0, log: [{ b: 1 }] } }).then(() => false, (e) => /unavailable/.test(e.message)));
}

console.log("closed by default");
{
  const s = system(), c = await candidate(s), ask = { command: "open_review", item_id: c.item_id }, before = s.rows();
  const other = async (over) => (await quiet(() => worker.fetch(new Request("https://engine.invalid/review/decide", { method: "POST", body: JSON.stringify(ask), headers: { "content-length": String(JSON.stringify(ask).length), authorization: `Bearer ${token("reviewer-a")}` } }), { ...s.env, ...over })));
  for (const [name, v] of [["missing", undefined], ["not JSON", "{"], ["with a self-grant", JSON.stringify(grants({ "reviewer-a": { granted_by: "reviewer-a" } }))], ["with a reviewer who also signs releases", JSON.stringify(grants({ "reviewer-b": { duties: ["release-signer"] } }))], ["with an endless grant", JSON.stringify(grants({ "reviewer-b": { expires_at: iso(4000) } }))]]) {
    const r = await other({ INTEL_REVIEWER_GRANTS: v });
    check(`grant list ${name}: refused for everyone, nothing saved`, r.status === 409 && (await r.json()).error.code === "no_grants" && s.rows() === before);
  }
  for (const [name, g] of [["expired", { granted_at: iso(-5), expires_at: iso(-1) }], ["revoked", { revoked_at: iso(-0.5) }], ["not yet valid", { granted_at: iso(1) }]]) {
    const r = await other({ INTEL_REVIEWER_GRANTS: JSON.stringify(grants({ "reviewer-a": g })) });
    check(`grant ${name}: refused`, r.status === 409 && (await r.json()).error.code === "reviewer-not-authorized");
    const x = system({ INTEL_REVIEWER_GRANTS: JSON.stringify(grants({ "steward-s": g })) }), id = (await x.k.observe(observation("1"))).canonical_id;
    check(`grant ${name}: the steward is refused as well`, (await x.decide("steward-s", right(id, "rag"))).code === "not_authorized");
  }
  check("stopped: no decision, no list", (await other({ INTEL_INGEST_STATE: "stopped" })).status === 503);
  check("no token: 401", (await s.raw("decide", null, ask)).status === 401 && (await s.raw("open", null, {})).status === 401);
}

console.log("hostile requests");
{
  const s = system(), c = await candidate(s), before = s.rows();
  const bad = [[], null, 1, {}, { command: "submit" }, { command: "promote", item_id: c.item_id }, { command: ["approve"] }, { command: "constructor" }, { command: "__proto__" },
    { command: "open_review", item_id: c.item_id, actor: { role: "reviewer", id: "reviewer-b" } }, { command: "open_review", item_id: c.item_id, at: iso(-3) },
    { command: "crosswalk", candidate_id: "x", decision: "merge", reviewer: "reviewer-b" }, { ...right(c.id, "rag"), recorded_by: "steward-s" }];
  const r = []; for (const b of bad) r.push(await s.decide("reviewer-a", b));
  check("unknown commands, processor commands and any claimed person or time: 400, nothing saved", r.every((x) => x.status === 400) && s.rows() === before, r.map((x) => [x.status, x.code]));
  const pem = "-----BEGIN PRIVATE " + "KEY-----";
  const sec = [approve(c, { rationale: pem }), { command: "crosswalk", candidate_id: "x", decision: "merge", reason: pem }, right(c.id, "rag", { note: pem }), approve(c, { evidence: [{ kind: pem, digest: "x" }] })];
  const rs = []; for (const b of sec) rs.push(await s.decide("reviewer-a", b));
  check("a credential in any text is refused before it is stored", rs.every((x) => x.status === 400 && x.code === "contains_secret") && s.rows() === before && !logs.some((l) => l.includes("BEGIN PRIVATE")), rs.map((x) => x.code));
  // Every field of every command with values of the wrong type: refused, never a crash or a grant.
  const odd = [null, 0, true, [], {}, { agent_id: 1 }, { kind: {}, system: [], uri: null }, "\u0000", "x".repeat(3000)];
  const shapes = { open_review: { item_id: c.item_id }, approve: approve(c), reject: { item_id: c.item_id, rationale: "r" }, revoke: { item_id: c.item_id, rationale: "r" }, crosswalk: { candidate_id: "x", decision: "merge", reason: "r", survivor: "x", alias: "x" }, record_right: { ...right(c.id, "rag"), valid_until: iso(5), note: "n" }, revoke_right: { subject: c.id, uses: ["rag"], reason: "r" }, record_derivation: { child: c.id, parents: [c.id] } };
  check("the fuzz covers every command", COMMANDS.every((x) => shapes[x]) && Object.keys(shapes).length === COMMANDS.length);
  const out = [];
  s.db.db.prepare("DELETE FROM ei_quota_counters").run();
  for (const [command, shape] of Object.entries(shapes)) for (const f of Object.keys(shape).filter((x) => x !== "command")) for (const v of odd) {
    const x = await s.k.decide({ id: /right$|derivation$/.test(command) ? "steward-s" : "reviewer-a", key_id: "k1", issued_at: iso(-1) }, { ...shape, command, [f]: v }).catch((e) => ({ ok: false, reason: `threw ${e.message}` }));
    if (/threw/.test(x.reason ?? "")) out.push([command, f, v, x.reason]);
  }
  check("wrong types in every field: an answer, never an exception", out.length === 0, out.slice(0, 6));
  check("and the logs still load and verify", verifyAudit((await s.k.load()).adm.log).ok);
  check("a decision over 32 KB is refused unread; the other paths keep 4 KB", (await s.raw("decide", "reviewer-a", { command: "reject", item_id: c.item_id, rationale: "x".repeat(33000) })).status === 413 && (await s.raw("open", "reviewer-a", { x: "y".repeat(5000) })).status === 413);
}

console.log("a damaged log");
{
  const s = system(), c = await candidate(s);
  s.db.db.exec("DROP TRIGGER trg_ei_event_log_no_update");
  s.db.db.prepare("UPDATE ei_event_log SET event_json = replace(event_json, 'submitter-p', 'someone-else') WHERE stream = 'admission'").run();
  const n = s.rows(), r = await s.decide("reviewer-a", { command: "open_review", item_id: c.item_id });
  check("a changed event stops every decision and list: 503, nothing saved", r.status === 503 && r.code === "store_error" && (await s.open()).status === 503 && s.rows() === n, r);
}

{
  const s = system(), c = await candidate(s);
  await s.decide("reviewer-a", { command: "reject", item_id: c.item_id, rationale: "does not reproduce" });
  const heads = (await s.k.load()).heads;
  const at = (recorded) => createKnowledge({ db: s.db, registry: loadGrants(s.env.INTEL_REVIEWER_GRANTS), environment: "intel-local", recorded });
  const reads = (k) => k.load().then(() => true, () => false);
  check("recorded heads: the log they were taken from loads, and so does a longer one", await reads(at(heads)) && (await candidate(s, "2")).ok && await reads(at(heads)));
  const t = system(), d = await candidate(t);
  await t.decide("reviewer-a", { command: "reject", item_id: d.item_id, rationale: "does not reproduce" });
  const kept = (await t.k.load()).heads;
  t.db.db.exec("DROP TRIGGER trg_ei_event_log_no_delete");
  t.db.db.prepare("DELETE FROM ei_event_log WHERE stream = 'admission' AND seq = ?").run(kept.admission.seq);
  const cut = createKnowledge({ db: t.db, registry: loadGrants(t.env.INTEL_REVIEWER_GRANTS), environment: "intel-local", recorded: kept });
  check("recorded heads: a log whose last decision was removed still verifies on its own, and is refused beside its recorded head", await reads(t.k) && !(await reads(cut)) && await cut.decide({ id: "reviewer-a", key_id: "k1", issued_at: iso(-1) }, { command: "open_review", item_id: d.item_id }).then(() => false, (e) => /shorter than the recorded head/.test(e.message)));
  check("recorded heads: a different history at the head is refused", !(await reads(at({ ...heads, admission: { ...heads.admission, hash: "f".repeat(64) } }))));
  for (const [name, r] of [["an unknown stream", { admissions: heads.admission }], ["no hash", { admission: { seq: 1 } }], ["null", null]]) { let threw = false; try { at(r); } catch { threw = true; } check(`recorded heads: ${name} is an error, not ignored`, threw); }
}

console.log("a retired subject");
{
  const s = system(), a = await candidate(s, "a");
  await s.decide("reviewer-a", { command: "reject", item_id: a.item_id, rationale: "wrong cause" });
  const again = async (kind, id) => {
    const sub = await s.k.submit("intel-processor", { command: "submit", submission: { contract: ADMISSION_CONTRACT, subject: { kind, id, digest: a.digest, data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "processor", id: "submitter-p" }, evidence: [] } });
    return s.k.submit("intel-processor", { command: "promote", item_id: sub.item.item_id, evidence: EV });
  };
  check("the rejected subject under another kind is refused", (await again("failure-pattern", a.id)).reason === "duplicate-subject");
  const copy = await s.k.observe(observation("b", { content_digest: dg("content-a") }));
  const q = (await s.open()).body.crosswalk.rows[0];
  await s.decide("reviewer-a", { command: "crosswalk", candidate_id: q.candidate_id, decision: "merge", survivor: copy.canonical_id, reason: "same" });
  check("so is a second identity merged with it, whichever of the two survives", (await again("repair-pattern", copy.canonical_id)).reason === "duplicate-subject");
}

console.log("how much is listed");
{
  const s = system();
  for (let i = 0; i < OPEN_LIMIT + 3; i++) await s.k.observe(observation(`m${i}`, { content_digest: dg("same") }));
  const o = (await s.open()).body.crosswalk;
  check("open returns a bounded page and the true total", o.rows.length === OPEN_LIMIT && o.total === pending((await s.k.load()).xw).length && o.total > OPEN_LIMIT, o.total);
}

check("nothing a reviewer typed reaches the Worker's log", !logs.some((l) => /Evidence reproduced|licence withdrawn|synthetic-reviewer/.test(l)));
const failed = results.filter((x) => !x).length;
// ── A whole register export is linked through the store ─────────────────────
{
  const s = system(), dir = path.join(root, "test/fixtures/intel-register/v1"), contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/master-register.v2.json"), "utf8"));
  const files = new Map(fs.readdirSync(dir).filter((f) => f !== "manifest.json").map((f) => [f, new Uint8Array(fs.readFileSync(path.join(dir, f)))]));
  const bundle = await loadExport({ manifestBytes: new Uint8Array(fs.readFileSync(path.join(dir, "manifest.json"))), files }, contract);
  const input = { plan: planImport(bundle, contract), manifest: bundle.manifest, contract };
  const first = await s.k.linkRegister(input), n = s.rows(), again = await s.k.linkRegister(input);
  check("register: an export is linked and saved in the event log", first.ok && first.linked > 0 && n > 0, first);
  check("register: linking the same export again saves nothing new", again.ok && again.linked === first.linked && s.rows() === n);
  check("register: a refused snapshot saves nothing", (await s.k.linkRegister({ ...input, plan: { refused: true, sheets: [] } })).ok === false && s.rows() === n);
}

console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
