/* One synthetic /api/v1 world, shared by suites that replay v1 reads against
 * the real code (#157, #166).
 *
 * This is the world test/v1-payloads.mjs builds, moved here unchanged so that
 * test/api-contract.mjs can replay the api.md /api/v1 examples against the
 * same data: registry lifecycle fixtures, a 6-candidate cohort with a withheld
 * row and a published snapshot, coverage, an excluded asset, an issuer entity,
 * and one accepted and one rejected correction. test/v1-payloads.mjs keeps its
 * own copy until the open PRs that edit it land; it can then import this.
 *
 * Ids are seeded: buildV1World() replaces crypto.randomUUID and
 * crypto.getRandomValues while it builds and restores them before it returns,
 * so the same ids come out every time. Synthetic only: these are not rankings
 * and are never published (#195).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "../d1.mjs";
import { applyEvent, mintRegistryId } from "../../worker/lib/registry-lifecycle.js";
import { createEntity, addRelationship } from "../../worker/lib/registry.js";
import { recordDecision, evaluate, decisionAt } from "../../worker/lib/inclusion.js";
import { appendPrice, appendSupply, latestPrice, latestSupply } from "../../worker/lib/observations.js";
import { registerLegacyModels } from "../../worker/lib/model-registry.js";
import { selectCohort } from "../../worker/lib/cohort-selection.js";
import { buildSnapshot, persistSnapshot } from "../../worker/lib/rank-snapshot.js";
import { computeCoverage, persistCoverage } from "../../worker/lib/coverage.js";
import { submitRequest, stewardAction } from "../../worker/lib/corrections.js";
import { licenceForTest } from "./test-licences.mjs";

licenceForTest("src:fixture");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const H = 3600000, DAY = 24 * H;
export const T = Date.parse("2026-11-02T00:00:00Z");
export const NOW = T + 2 * DAY;
const iso = (t) => new Date(t).toISOString();
const E18 = "000000000000000000";
const S = (id) => ({ subject_type: "asset", subject_id: id });
const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };
const prov = (t, k) => ({ sourceRef: "steward", observedAt: t, recordedAt: t + 1000, recordedBy: "steward:fixture", evidenceLocator: `fixture:v1-payloads#${k}`, evidenceHash: null });
const LC = Object.fromEntries(["01-ticker-collision", "02-contract-migration", "03-redenomination"].map((n) =>
  [n, JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/registry-lifecycle", `${n}.json`), "utf8"))]));
const good = (o = {}) => ({ identity: "resolved", class: "protocol_token", independent_sources: 3, supply_attributable: true,
  data_age_s: 3600, duplicate_of: null, licence_restricted: false, symbol: "TKN", name: "Token", ...o });

async function world() {
  const db = new D1(path.join(root, "migrations"));
  // Seeded ids: registry ids through the injectable `random`; observation
  // (pob_/sob_) and request (crq_) ids through a seeded crypto until the
  // capture ends (capture() restores it), so content hashes pin too.
  let seed = 0x5eed;
  const byte = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24);
  const random = () => Uint8Array.from({ length: 16 }, byte);
  crypto.randomUUID = () => [...random()].map((x) => x.toString(16).padStart(2, "0")).join("").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
  crypto.getRandomValues = (a) => { for (let i = 0; i < a.length; i++) a[i] = byte(); return a; };
  for (const n of Object.keys(LC)) for (const e of LC[n].events) await applyEvent(db, e);
  // Six candidates; candidate 1 has conflicting price sources (withheld).
  const cands = [];
  for (let i = 0; i < 6; i++) {
    const id = await mintRegistryId(db, "asset", { random });
    await applyEvent(db, { eventKey: `pl:create:${i}`, op: "create-asset", reason: "payload fixture", args: { id, effectiveAt: T - 30 * DAY }, prov: prov(T - 30 * DAY, `c${i}`) });
    await applyEvent(db, { eventKey: `pl:ticker:${i}`, op: "rename", reason: "payload fixture", args: { subjectId: id, nameKind: "ticker", value: `PL${i}`, effectiveAt: T - 30 * DAY }, prov: prov(T - 30 * DAY, `t${i}`) });
    await recordDecision(db, { subject: S(id), result: evaluate(good()), decided_at: T - DAY, decided_by: "job:fixture", class: "protocol_token", chains: ["eip155:1"] });
    const ev = (k) => ({ subject: S(id), source_id: "src:fixture", evidence_locator: `fixture:v1-payloads#${k}${i}`, observed_at: T - H, ingested_at: T - H + 1000, status: "observed" });
    await appendPrice(db, { ...ev("p"), quote_currency: "USD", price: String(10 - i) + ".5", source_kind: "aggregator" });
    await appendSupply(db, { ...ev("s"), definition: "circulating", amount_base: "1000000" + E18, decimals: 18, units: "token", attribution: "third_party_computed", methodology_ref: "fixture" });
    cands.push({ id, i, flags: i === 1 ? { conflictingSources: true } : {} });
  }
  const members = [];
  for (const { id, flags } of cands) {
    const d = await decisionAt(db, S(id), T);
    const p = await latestPrice(db, S(id), { asOf: T });
    const s = await latestSupply(db, S(id), "circulating", { asOf: T });
    members.push({ subject: S(id), inclusion: { decision: d.decision, reasons: d.reasons },
      price: { amount: p.price, currency: p.quote_currency, observed_at: iso(p.observed_at) },
      supply: { base: s.amount_base, decimals: s.decimals, observed_at: iso(s.observed_at) }, flags,
      inputs: { price_obs_id: p.obs_id, supply_obs_id: s.obs_id, source_verdict: flags.conflictingSources ? "conflicting" : "agreed" } });
  }
  const sel = selectCohort(members, { size: 4 });
  const built = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: sel.members });
  const pub = await persistSnapshot(db, built, { now: iso(T + 2 * H) });
  if (pub.status !== "published") throw new Error(JSON.stringify(pub));
  const header = await db.prepare("SELECT * FROM rank_snapshots WHERE snapshot_id = ?").bind(pub.snapshot_id).first();
  const rows = (await db.prepare("SELECT * FROM rank_snapshot_rows WHERE snapshot_id = ? ORDER BY subject_id").bind(pub.snapshot_id).all()).results;
  const legs = new Map(rows.filter((r) => r.row_status === "ranked").map((r) => [r.subject_id, [{ chain: "eip155:1", leg: "native", counted: true, supply: { base: "1000000" + E18, decimals: 18 } }]]));
  await persistCoverage(db, header, computeCoverage({ header, rows, chains: new Map(cands.map((c) => [c.id, ["eip155:1"]])), legs }), { now: iso(T + 2 * H) });

  // An excluded asset (impersonating name, no independent sources) outside the cohort.
  const X = await mintRegistryId(db, "asset", { random });
  await applyEvent(db, { eventKey: "pl:create:x", op: "create-asset", reason: "payload fixture", args: { id: X, effectiveAt: T - 30 * DAY }, prov: prov(T - 30 * DAY, "cx") });
  await recordDecision(db, { subject: S(X), result: evaluate(good({ symbol: "ETH", name: "Visit eth-claim.example to claim", independent_sources: 0 })), decided_at: T - DAY, decided_by: "job:fixture", class: "protocol_token", chains: ["eip155:990001"] });

  // Issuer entity for the first ranked candidate.
  const ranked = cands[0].id, withheld = cands[1].id;
  const E = await mintRegistryId(db, "entity", { random });
  await createEntity(db, { id: E, kind: "issuer", validFrom: T - 30 * DAY }, prov(T - 30 * DAY, "e"), { reason: "issuer", eventKey: "pl:e" });
  await addRelationship(db, { kind: "issued_by", fromId: ranked, toId: E, validFrom: T - 30 * DAY }, prov(T - 30 * DAY, "r"), { reason: "issuer link", eventKey: "pl:r" });

  // Corrections: one rejected, one accepted through a #152 operation.
  const B = LC["01-ticker-collision"].ids.B;
  const rq1 = (await submitRequest(db, { subject_id: ranked, field: "issuer", claimed_value: "Someone else", evidence_links: ["https://x.example.invalid/a"], reporter_contact: "private@example.invalid", note: "private note" }, { now: T })).request_id;
  await stewardAction(db, rq1, { state: "rejected", actor: "steward:s1", reason: "evidence-insufficient" }, { now: T + H });
  const rq2 = (await submitRequest(db, { subject_id: B, field: "ticker", claimed_value: "ABD", evidence_links: ["https://x.example.invalid/b"] }, { now: T })).request_id;
  await stewardAction(db, rq2, { state: "accepted", actor: "steward:s1", reason: "applied-as-requested",
    apply: { op: "correct", reason: "corrections #158", args: { subjectId: B, nameKind: "ticker", value: "ABD" }, prov: prov(T + 2 * H, "corr") } }, { now: T + 2 * H });
  // The model registry as #176 registers it: the models already in use.
  await registerLegacyModels(db, new Date(T - 30 * DAY).toISOString());
  return { db, ranked, withheld, E, B, X, tomb: LC["03-redenomination"].ids.A, deployed: LC["02-contract-migration"].ids.A };
}

// The world, with seeded ids, and the real crypto put back afterwards.
export async function buildV1World() {
  try { return await world(); } finally { delete crypto.randomUUID; delete crypto.getRandomValues; }
}
