/* Crosswalk write side and observation attribution (#154 → #161).
 * Standalone: `node test/crosswalk-apply.mjs`. Synthetic listings only.
 */
import { D1 } from "./d1.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintId } from "../worker/lib/ids.js";
import { createAsset, addDeployment, addMapping, closeRow } from "../worker/lib/registry.js";
import { reconcile } from "../worker/lib/reconcile.js";
import { applyAcceptedProposals, proposalKey, mappingAt, attributeObservation, listingEvidence } from "../worker/lib/crosswalk-apply.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
let net = 0; globalThis.fetch = async () => { net++; throw new Error("no network"); };
const T0 = 1764000000000, DAY = 86400000;
const db = new D1(path.join(root, "migrations"));
const prov = (t, k) => ({ sourceRef: "steward", observedAt: t, recordedAt: t + 1000, recordedBy: "steward:fixture", evidenceLocator: `fixture:crosswalk#${k}`, evidenceHash: null });

const [A, B, C] = [mintId("asset"), mintId("asset"), mintId("asset")];
for (const [i, id] of [A, B, C].entries()) await createAsset(db, { id, validFrom: T0 }, prov(T0, `a${i}`), { reason: "fixture", eventKey: `xwt:a${i}` });
const KEYS = { A: "eip155:990001/erc20:0x" + "a".repeat(40), B: "eip155:990001/erc20:0x" + "b".repeat(40), C: "eip155:990002/erc20:0x" + "c".repeat(40) };
const REG = { deployments: [
  { id: mintId("deployment"), natural_key: KEYS.A, asset_id: A, decimals: 18 },
  { id: mintId("deployment"), natural_key: KEYS.B, asset_id: B, decimals: 6 },
  { id: mintId("deployment"), natural_key: KEYS.C, asset_id: C, decimals: 8 },
], mappings: [] };
const dep = (k) => { const [chain, asset] = k.split("/"); const [cn, cr] = chain.split(":"); const [an, ar] = asset.split(":"); return { chainNamespace: cn, chainReference: cr, assetNamespace: an, assetReference: ar }; };
const run = { ok: true, timedOut: false, pagesExpected: 1, pagesReceived: 1 };
const L1 = [{ provider: "provider-a", observedAt: T0 + DAY, run, items: [
  { providerId: "pa-1", providerIdKind: "asset", ticker: "AAA", deployments: [dep(KEYS.A)] },
  { providerId: "pa-2", providerIdKind: "asset", ticker: "BBB", deployments: [dep(KEYS.B)] },
] }, { provider: "provider-b", observedAt: T0 + DAY, run, items: [
  // provider-b attaches C's contract to its id pb-9, and also lists A's contract under pb-1
  { providerId: "pb-1", providerIdKind: "asset", ticker: "AAA", deployments: [dep(KEYS.A)] },
  { providerId: "pb-9", providerIdKind: "asset", ticker: "CCC", deployments: [dep(KEYS.C)] },
] }];

const r1 = reconcile(L1, REG);
const keys = r1.proposals.map(proposalKey);
check("reconcile proposes contract-exact mappings for every unmapped listed id", r1.proposals.length === 4 && r1.proposals.every((p) => p.method === "contract-exact"), r1.proposals);

/* --- acceptance writes with the listing's provenance --- */
const accepted = new Set(keys.filter((k) => !k.includes("pa-2")));
const now = T0 + 2 * DAY;
const out = await applyAcceptedProposals(db, r1, L1, { accepted, steward: "steward:alice", recordedAt: now, sourceRefFor: (p) => `src:${p}` });
check("accepted proposals applied; unaccepted ones await the steward", out.filter((o) => o.status === "applied").length === 3 && out.find((o) => o.key.includes("pa-2")).status === "awaiting-steward", out);
const row = await db.prepare("SELECT * FROM registry_identifier_mappings WHERE provider = 'provider-a' AND provider_id = 'pa-1'").first();
const ev = await listingEvidence(L1[0]);
check("mapping keeps the listing's provenance", row.source_ref === "src:provider-a" && row.observed_at === T0 + DAY && row.valid_from === T0 + DAY && row.recorded_at === now && row.recorded_by === "steward:alice" && row.evidence_locator === `${ev.locator}#pa-1` && row.evidence_hash === ev.hash, row);
check("evidence hash is a content hash of the listing as received", /^[0-9a-f]{64}$/.test(ev.hash) && ev.hash !== (await listingEvidence({ ...L1[0], items: L1[0].items.slice(0, 1) })).hash);
const ledger = await db.prepare("SELECT COUNT(*) AS n FROM registry_events WHERE event_key LIKE 'xw:%'").first();
check("each applied mapping recorded one registry event", ledger.n === 3, ledger);

const replay = await applyAcceptedProposals(db, r1, L1, { accepted, steward: "steward:alice", recordedAt: now + 5, sourceRefFor: (p) => `src:${p}` });
check("replaying the acceptance writes nothing", replay.filter((o) => o.status === "no-op").length === 3 && (await db.prepare("SELECT COUNT(*) AS n FROM registry_identifier_mappings").first()).n === 3, replay);

let threw = false; try { await applyAcceptedProposals(db, r1, L1, { accepted, steward: "job:auto", recordedAt: now }); } catch { threw = true; }
check("acceptance needs a steward actor, never a job", threw);

/* --- stale and blocked --- */
{
  // A later run where provider-a's pa-1 now claims B's contract: the mapping conflicts.
  const L2 = [{ provider: "provider-a", observedAt: T0 + 3 * DAY, run, items: [{ providerId: "pa-1", providerIdKind: "asset", deployments: [dep(KEYS.B)] }] }];
  const reg2 = { ...REG, mappings: (await db.prepare("SELECT provider, provider_id_kind, provider_id, subject_id, state FROM registry_identifier_mappings").all()).results };
  const r2 = reconcile(L2, reg2);
  check("a remapping conflict proposes nothing and blocks both subjects", r2.proposals.length === 0 && r2.blocked_subjects.includes(A) && r2.blocked_subjects.includes(B), r2);
  // A stale proposal (computed before another mapping was accepted) is refused.
  const stale = { proposals: [{ provider: "provider-a", provider_id_kind: "asset", provider_id: "pa-1", subject_id: B, method: "contract-exact", evidence: [KEYS.B] }], blocked_subjects: [] };
  const s = await applyAcceptedProposals(db, stale, L2, { accepted: new Set([proposalKey(stale.proposals[0])]), steward: "steward:alice", recordedAt: now + DAY });
  check("a stale proposal against a different current mapping is rejected", s[0].status === "rejected-stale" && s[0].current[0] === A, s);
  const blk = await applyAcceptedProposals(db, { ...stale, blocked_subjects: [B] }, L2, { accepted: new Set([proposalKey(stale.proposals[0])]), steward: "steward:alice", recordedAt: now + DAY });
  check("a proposal for a blocked subject is rejected", blk[0].status === "rejected-blocked");
}

/* --- a failed or partial provider run changes no mapping (#154) --- */
{
  const snap = async () => JSON.stringify((await db.prepare("SELECT * FROM registry_identifier_mappings ORDER BY id").all()).results);
  const events = async () => (await db.prepare("SELECT COUNT(*) AS n FROM registry_events").first()).n;
  const D = mintId("asset");
  await createAsset(db, { id: D, validFrom: T0 }, prov(T0, "aD"), { reason: "fixture", eventKey: "xwt:aD" });
  const KD = "eip155:990003/erc20:0x" + "d".repeat(40);
  const fresh = { proposals: [{ provider: "provider-c", provider_id_kind: "asset", provider_id: "pc-1", subject_id: D, method: "contract-exact", evidence: [KD] }], blocked_subjects: [] };
  const item = [{ providerId: "pc-1", providerIdKind: "asset", deployments: [dep(KD)] }];
  const bad = {
    partial: { provider: "provider-c", observedAt: T0 + 4 * DAY, run: { ok: true, pagesExpected: 3, pagesReceived: 1 }, items: item },
    timeout: { provider: "provider-c", observedAt: T0 + 4 * DAY, run: { ok: true, timedOut: true }, items: item },
    failed: { provider: "provider-c", observedAt: T0 + 4 * DAY, run: { ok: false }, items: item },
    empty: { provider: "provider-c", observedAt: T0 + 4 * DAY, run, items: [] },
  };
  for (const [name, listing] of Object.entries(bad)) {
    const before = await snap(), ev0 = await events();
    const r = await applyAcceptedProposals(db, fresh, [listing], { accepted: new Set([proposalKey(fresh.proposals[0])]), steward: "steward:alice", recordedAt: T0 + 5 * DAY });
    check(`a ${name} run: an accepted proposal is refused and the mapping table is byte-identical, no event`,
      r[0].status === "rejected-incomplete-run" && (await snap()) === before && (await events()) === ev0, r);
  }
  const good = await applyAcceptedProposals(db, fresh, [{ ...bad.partial, run }], { accepted: new Set([proposalKey(fresh.proposals[0])]), steward: "steward:alice", recordedAt: T0 + 5 * DAY });
  check("the same proposal from a complete run applies", good[0].status === "applied", good);
}

/* --- closed by a steward, then listed again --- */
{
  const F = mintId("asset"), KF = "eip155:990003/erc20:0x" + "f".repeat(40), t = (n) => T0 + n * DAY;
  await createAsset(db, { id: F, validFrom: T0 }, prov(T0, "aF"), { reason: "fixture", eventKey: "xwt:aF" });
  const p = { proposals: [{ provider: "provider-d", provider_id_kind: "asset", provider_id: "pd-1", subject_id: F, method: "contract-exact", evidence: [KF] }], blocked_subjects: [] };
  const at = (n) => [{ provider: "provider-d", observedAt: t(n), run, items: [{ providerId: "pd-1", providerIdKind: "asset", deployments: [dep(KF)] }] }];
  const take = async (n, rec) => (await applyAcceptedProposals(db, p, at(n), { accepted: new Set([proposalKey(p.proposals[0])]), steward: "steward:alice", recordedAt: t(rec) }))[0].status;
  const first = await take(1, 2), again = await take(1, 2);
  const open = () => db.prepare("SELECT id FROM registry_identifier_mappings WHERE provider = 'provider-d' AND valid_to IS NULL").first();
  await closeRow(db, "registry_identifier_mappings", (await open()).id, { validTo: t(5) }, prov(t(5), "cF"), { reason: "delisted", eventKey: "xwt:cF" });
  const replay = await take(1, 6), seenBefore = await take(4, 6), none = await open();
  const later = await take(7, 8), rows = (await db.prepare("SELECT valid_from, valid_to FROM registry_identifier_mappings WHERE provider = 'provider-d' ORDER BY id").all()).results;
  check("relisted: replaying the first acceptance is a no-op, and a listing from before the closing cannot reopen it", [first, again, replay, seenBefore].join() === "applied,no-op,no-op,rejected-stale" && none === null, [first, again, replay, seenBefore]);
  check("relisted: a newer listing opens a new mapping and the closed one stays as it was", later === "applied" && rows.length === 2 && rows[0].valid_to === t(5) && rows[1].valid_from === t(7) && rows[1].valid_to === null, [later, rows]);
}

/* --- attribution of observations (#161 input) --- */
{
  const at = T0 + 2 * DAY;
  const ok = await attributeObservation(db, { provider: "provider-a", provider_id: "pa-1", subject_id: A, observed_at: at, ingested_at: at + 1000 });
  check("observation through a valid mapping is attributed, with the mapping's provenance", ok.verdict === "attributed" && ok.usable && ok.mapping.provenance.evidence_hash === ev.hash, ok);
  const before = await attributeObservation(db, { provider: "provider-a", provider_id: "pa-1", subject_id: A, observed_at: T0 + DAY - 1, ingested_at: T0 + DAY });
  check("observation before the provider listed the id is unmapped", before.verdict === "unmapped" && !before.usable);
  const early = await attributeObservation(db, { provider: "provider-a", provider_id: "pa-1", subject_id: A, observed_at: T0 + DAY + 10, ingested_at: T0 + DAY + 20 });
  check("observation ingested before the mapping was recorded is not re-attributed later", early.verdict === "unmapped", early);
  const mm = await attributeObservation(db, { provider: "provider-b", provider_id: "pb-9", subject_id: A, observed_at: at, ingested_at: at });
  check("observation filed under the wrong subject is a mismatch", mm.verdict === "mismatch" && !mm.usable && mm.mapping.subject_id === C);
  const un = await attributeObservation(db, { provider: "provider-a", provider_id: "pa-2", subject_id: B, observed_at: at, ingested_at: at });
  check("observation for an id still awaiting the steward is unmapped", un.verdict === "unmapped");
  // A disputed mapping (steward marks it) makes the provider id unusable.
  await db.prepare(`INSERT INTO registry_identifier_mappings (provider, provider_id_kind, provider_id, subject_id, method, confidence, state, valid_from,
    source_ref, observed_at, recorded_at, recorded_by, evidence_locator) VALUES ('provider-b', 'asset', 'pb-1', ?, 'steward', 'low', 'disputed', ?, 'steward', ?, ?, 'steward:bob', 'fixture:dispute')`).bind(B, T0 + DAY, T0 + 4 * DAY, T0 + 4 * DAY).run();
  const dis = await attributeObservation(db, { provider: "provider-b", provider_id: "pb-1", subject_id: A, observed_at: T0 + 5 * DAY, ingested_at: T0 + 5 * DAY });
  check("a disputed mapping makes the observation unusable", dis.verdict === "disputed" && !dis.usable, dis);
  const hist = await attributeObservation(db, { provider: "provider-b", provider_id: "pb-1", subject_id: A, observed_at: at, ingested_at: at });
  check("an observation ingested before the dispute keeps its attribution (bitemporal)", hist.verdict === "attributed", hist);
}
/* --- S04-019: a corrected mapping keeps the listing's provenance on the closed row --- */
{
  const old = await db.prepare("SELECT * FROM registry_identifier_mappings WHERE provider = 'provider-b' AND provider_id = 'pb-9' AND valid_to IS NULL").first();
  const tFix = T0 + 10 * DAY;
  const sp = { sourceRef: "steward", observedAt: tFix, recordedAt: tFix + 1000, recordedBy: "steward:bob", evidenceLocator: "fixture:crosswalk#pb-9-correction", evidenceHash: null };
  const closed = await closeRow(db, "registry_identifier_mappings", old.id, { validTo: tFix }, sp, { reason: "pb-9 is B per issuer filing", eventKey: "xwfix:pb-9:close" });
  const added = await addMapping(db, { provider: "provider-b", providerId: "pb-9", subjectId: B, method: "steward", validFrom: tFix }, sp, { reason: "pb-9 is B per issuer filing", eventKey: "xwfix:pb-9:add" });
  check("S04-019: the mapping is corrected by closing the old row and adding a steward row", closed.status !== "rejected-conflict" && closed.status !== "not-found" && added, { closed, added });
  const after = await db.prepare("SELECT * FROM registry_identifier_mappings WHERE id = ?").bind(old.id).first();
  const keep = ["provider", "provider_id", "subject_id", "method", "source_ref", "observed_at", "recorded_at", "recorded_by", "evidence_locator", "evidence_hash", "valid_from"];
  check("S04-019: the closed row keeps every provenance field of the original listing", keep.every((k) => after[k] === old[k]) && after.valid_to === tFix,
    keep.filter((k) => after[k] !== old[k]));
  const was = await mappingAt(db, { provider: "provider-b", providerId: "pb-9", at: T0 + 5 * DAY, knownAt: tFix + 5 * DAY });
  const is = await mappingAt(db, { provider: "provider-b", providerId: "pb-9", at: tFix + DAY, knownAt: tFix + 5 * DAY });
  check("S04-019: before the correction the id maps to C with the listing's evidence hash", was.status === "mapped" && was.subject_id === C && was.provenance.evidence_hash === old.evidence_hash && was.provenance.source_ref === "src:provider-b", was);
  check("S04-019: after it, to B with the steward's provenance", is.status === "mapped" && is.subject_id === B && is.provenance.method === "steward" && is.provenance.recorded_by === "steward:bob", is);
  const hist = await attributeObservation(db, { provider: "provider-b", provider_id: "pb-9", subject_id: C, observed_at: T0 + 5 * DAY, ingested_at: T0 + 5 * DAY + 1000 });
  const nowObs = await attributeObservation(db, { provider: "provider-b", provider_id: "pb-9", subject_id: B, observed_at: tFix + DAY, ingested_at: tFix + DAY + 1000 });
  check("S04-019: an observation from before the correction stays attributed to C, with the original provenance", hist.verdict === "attributed" && hist.mapping.subject_id === C && hist.mapping.provenance.evidence_hash === old.evidence_hash && hist.mapping.provenance.mapping_id === old.id, hist);
  check("S04-019: a later observation is attributed to B", nowObs.verdict === "attributed" && nowObs.mapping.subject_id === B, nowObs);
}

check("no network calls", net === 0);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} crosswalk-apply checks passed`);
process.exit(failed.length ? 1 : 0);
