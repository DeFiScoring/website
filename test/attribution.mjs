/* Operator and entity attribution storage (#513): migration 0068 and
 * worker/lib/attributions-d1.js. Every check runs on the node:sqlite shim and
 * on workerd's own D1 (Miniflare, local, offline). Synthetic values only.
 * The measurement rules themselves are in test/common-dimensions.mjs, section 8.
 */
import path from "node:path";
import * as H from "../scripts/workerd-harness.mjs";
import { D1 } from "./d1.mjs";
import { mintId, toChecksumAddress } from "../worker/lib/ids.js";
import { createEntity } from "../worker/lib/registry.js";
import { measureConcentration, attributionProblems, concentrationOutputProblems } from "../worker/lib/concentration.js";
import { d1AttributionStore, participantKey } from "../worker/lib/attributions-d1.js";

const results = [];
let where = "";
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + where + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

let seq = 0;
const random = () => { const b = new Uint8Array(16); b[15] = ++seq; b[11] = 0x13; return b; };
const [E1, E2, NOBODY] = Array.from({ length: 3 }, () => mintId("entity", { random }));
const T = (s) => Date.parse(s);
const prov = (recorded, over = {}) => ({ sourceRef: "fixture:operators", observedAt: T(recorded), recordedAt: T(recorded), recordedBy: "steward:t", evidenceLocator: "fixture:attribution", evidenceHash: null, ...over });
const NET = "eip155:1", [K1, K2, K3, K4] = ["a1", "b2", "c3", "d4"].map((x) => "0x" + x.repeat(48));
const ADDR = "0x" + "ab".repeat(20);
const att = (over = {}) => ({ participant: K1, participant_kind: "validator_key", network: NET, entity_id: E1, level: "entity", method: "source_declared", confidence: "high",
  source: "src:fixture", valid_from: "2026-01-01T00:00:00Z", ...over });

async function scenario(db) {
  const s = d1AttributionStore(db), LATE = T("2026-12-01"), rec = "2026-02-01T00:00:00Z";
  const count = async (t) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n;
  for (const id of [E1, E2]) await createEntity(db, { id, kind: "other", validFrom: 0 }, prov(rec), { reason: "fixture" });
  const read = (over = {}) => s.attributions({ network: NET, level: "entity", known_at: LATE, ...over });
  const measure = async (as_of, over = {}, readOver = {}) => measureConcentration([{ participant: K1, weight: 30 }, { participant: K2, weight: 20 }, { participant: K3, weight: 10 }, { participant: K4, weight: 40 }],
    { level: "entity", n: 1, as_of, network: NET, min_confidence: "medium", attributions: await read(readOver), ...over });

  check("nothing recorded: every key is unattributed, not independent by assumption", (await measure("2026-03-01T00:00:00Z")).unattributed_share === 1);

  const r1 = await s.record(att(), prov(rec));
  await s.record(att({ participant: K2 }), prov(rec));
  await s.record(att({ participant: K3 }), prov(rec));
  const rows = await read();
  check("an attribution reads back as a valid contract record with method, confidence, source and validity",
    r1.action === "recorded" && rows.length === 3 && rows.every((r) => attributionProblems(r).length === 0) && rows.some((r) => r.participant === K1 && r.method === "source_declared" && r.confidence === "high" && r.source === "src:fixture" && r.valid_from === "2026-01-01T00:00:00.000Z" && r.valid_to === null), rows);
  check("the same record sent twice is stored once, whatever the case of a hex key",
    (await s.record(att(), prov(rec))).action === "unchanged" && (await s.record(att({ participant: "0x" + "A1".repeat(48) }), prov("2026-02-02T00:00:00Z"))).action === "unchanged" && await count("registry_attributions") === 3);
  const m = await measure("2026-03-01T00:00:00Z"), addr = await measure("2026-03-01T00:00:00Z", { level: "address" });
  const top = (x) => x.metrics.unattributed_independent.top_n_share;
  check("three keys of one entity: higher concentration at entity level than at address level, with 0.4 unattributed",
    top(m) === 0.6 && top(addr) === 0.4 && m.unattributed_share === 0.4 && concentrationOutputProblems(m).length === 0, m);

  const bad = async (over, p = prov(rec)) => (await s.record(att(over), p)).problems || [];
  check("refused: no method, no confidence, no source, no validity, an unknown kind, a wallet, a chain name, a wrong id",
    (await bad({ method: undefined })).includes("method_invalid") && (await bad({ confidence: undefined })).includes("confidence_invalid") && (await bad({ source: "" })).includes("source_missing")
    && (await bad({ valid_from: undefined })).includes("valid_from_invalid") && (await bad({ participant_kind: "wallet" })).includes("participant_kind_invalid")
    && (await bad({ network: "ethereum" })).includes("network_not_caip2") && (await bad({ entity_id: "someone" })).includes("entity_id_not_ent"));
  check("refused: a steward review without the reviewer, no provenance, an entity the registry does not have, a status of its own",
    (await bad({ method: "steward_reviewed" })).join() === "reviewed_by_missing" && (await bad({}, { ...prov(rec), evidenceLocator: "" })).length === 1
    && (await bad({ entity_id: NOBODY })).join() === "unknown_entity" && (await bad({ status: "disputed" })).join() === "status_is_set_by_an_event");
  check("an address follows the chain's rule: a wrong checksum is refused, every valid spelling is one key",
    participantKey(ADDR, "operator_address", NET) === ADDR && participantKey(toChecksumAddress(ADDR), "operator_address", NET) === ADDR
    && (await bad({ participant: "0xAb" + "ab".repeat(19), participant_kind: "operator_address" })).join() === "participant_not_valid_for_network");

  // An attribution ends: dates before the end keep it.
  const end = await s.setState(r1.attribution_id, { status: "current", valid_to: "2026-06-01T00:00:00Z", reason: "key moved" }, prov("2026-06-05T00:00:00Z"));
  check("an ended attribution applies before its end and not from it", end.action === "recorded" && top(await measure("2026-05-31T00:00:00Z")) === 0.6
    && (await measure("2026-06-01T00:00:00Z")).unattributed.some((u) => u.participant === K1 && u.reason === "not_valid_at_as_of"));
  check("read as known before the end was recorded, it is still open", (await read({ known_at: T("2026-06-04") })).find((r) => r.participant === K1).valid_to === null
    && (await read({ known_at: T("2026-01-31") })).length === 0);
  check("the same end again is unchanged", (await s.setState(r1.attribution_id, { status: "current", valid_to: "2026-06-01T00:00:00Z", reason: "again" }, prov("2026-06-06T00:00:00Z"))).action === "unchanged");

  // Two sources disagree on K2.
  const other = await s.record(att({ participant: K2, entity_id: E2, source: "src:other" }), prov("2026-03-01T00:00:00Z"));
  const conflict = await measure("2026-03-02T00:00:00Z");
  check("two sources naming different entities are both kept: conflicting, weight unattributed", conflict.state === "conflicting" && conflict.unattributed.find((u) => u.participant === K2).candidate_entities.length === 2, conflict);
  await s.setState(other.attribution_id, { status: "disputed", reason: "operator denies it" }, prov("2026-03-03T00:00:00Z"));
  check("a disputed record no longer applies, stays readable, and can be reinstated", (await measure("2026-03-02T00:00:00Z")).state === "assessed" && (await read()).find((r) => r.attribution_id === other.attribution_id).status === "disputed"
    && (await s.setState(other.attribution_id, { status: "current", reason: "confirmed" }, prov("2026-03-04T00:00:00Z"))).ok);
  check("the latest event decides: reinstated reads current, and conflicts again", (await read()).find((r) => r.attribution_id === other.attribution_id).status === "current" && (await measure("2026-03-02T00:00:00Z")).state === "conflicting"
    && (await read({ known_at: T("2026-03-03T12:00:00Z") })).find((r) => r.attribution_id === other.attribution_id).status === "disputed");
  await s.setState(r1.attribution_id, { status: "disputed", reason: "under review" }, prov("2026-06-10T00:00:00Z"));
  await s.setState(r1.attribution_id, { status: "current", reason: "review closed" }, prov("2026-06-11T00:00:00Z"));
  check("a later change of status keeps the end date", (await read()).find((r) => r.attribution_id === r1.attribution_id).valid_to === "2026-06-01T00:00:00.000Z");
  const mine = (await read()).find((r) => r.participant === K2 && r.entity_id === E1).attribution_id;
  const sup = (id, by, at = "2026-03-05T00:00:00Z") => s.setState(id, { status: "superseded", superseded_by: by, reason: "replaced" }, prov(at));
  const k3 = (await read()).find((r) => r.participant === K3).attribution_id;
  check("superseding needs a live record of the same participant; it cannot point at itself or at nothing",
    (await sup(mine, k3)).reason === "refused" && (await sup(mine, mine)).reason === "refused" && (await sup(mine, null)).reason === "refused" && (await sup(mine, other.attribution_id)).ok);
  check("a superseded record is final, names its replacement, and cannot replace its own replacement",
    (await read()).find((r) => r.attribution_id === mine).superseded_by === other.attribution_id && (await s.setState(mine, { status: "current", reason: "x" }, prov("2026-03-06T00:00:00Z"))).reason === "refused"
    && (await sup(other.attribution_id, mine, "2026-03-06T00:00:00Z")).reason === "refused" && (await s.record(att({ participant: K2 }), prov(rec))).reason === "already_superseded");
  const why = async (id, state, at) => (await s.setState(id, { reason: "x", ...state }, prov(at))).problems?.join();
  const codes = [await why(other.attribution_id, { status: "withdrawn" }, "2026-03-01T00:00:00Z"), await why(mine, { status: "current" }, "2026-03-06T00:00:00Z"), await why(other.attribution_id, { status: "superseded", superseded_by: k3 }, "2026-03-06T00:00:00Z"),
    await why(other.attribution_id, { status: "superseded" }, "2026-03-06T00:00:00Z")];
  check("a refused event names the rule in a fixed code, never the database's text", codes.join() === "out_of_order_or_ends_before_it_starts,state_is_final,replacement_not_live_or_not_alike,state_not_allowed", codes);
  check("an event out of order, without a reason, or ending before the start is refused", (await s.setState(other.attribution_id, { status: "withdrawn", reason: "x" }, prov("2026-03-01T00:00:00Z"))).reason === "refused"
    && (await s.setState(k3, { status: "withdrawn" }, prov("2026-04-01T00:00:00Z"))).problems.join() === "reason_missing" && (await s.setState(k3, { status: "current", valid_to: "2025-01-01T00:00:00Z", reason: "x" }, prov("2026-04-01T00:00:00Z"))).reason === "refused");

  // Inferred attributions keep their label.
  await s.record(att({ participant: K4, entity_id: E2, method: "inferred", confidence: "medium" }), prov(rec));
  const withInf = await measure("2026-03-10T00:00:00Z"), without = await measure("2026-03-10T00:00:00Z", { allowed_methods: ["self_declared", "source_declared", "steward_reviewed"] });
  check("an inferred attribution is shown with its method, and a consumer can exclude it",
    withInf.groups.find((g) => g.unit === E2).attributions.some((a) => a.label === "inferred (medium confidence)") && without.unattributed.find((u) => u.participant === K4).reason === "method_excluded", withInf.groups);
  check("a read limited to some participants returns only those", (await read({ participants: ["0x" + "D4".repeat(48)] })).map((r) => r.participant).join() === K4 && (await read({ participants: [] })).length === 0);
  check("another network or level reads nothing", (await read({ network: "eip155:100" })).length === 0 && (await read({ level: "operator" })).length === 0);

  // Entity roles
  const role = { entity_id: E1, role: "staking_operator", valid_from: "2026-01-01T00:00:00Z" };
  const roles = (as_of, known) => s.rolesAsOf(E1, { as_of: T(as_of), known_at: T(known) });
  const a1 = await s.addRole(role, prov(rec)), a2 = await s.addRole(role, prov(rec));
  await s.addRole({ ...role, role: "sequencer_operator" }, prov(rec));
  check("one entity can hold several network roles; an open role is not opened twice", a1.action === "recorded" && a2.action === "unchanged" && (await roles("2026-03-01", "2026-12-01")).join() === "sequencer_operator,staking_operator");
  check("an unknown role or entity is refused", (await s.addRole({ ...role, role: "issuer" }, prov(rec))).reason === "invalid" && (await s.addRole({ ...role, entity_id: NOBODY }, prov(rec))).reason === "unknown_entity");
  const early = await s.endRole({ ...role, valid_to: "2025-01-01T00:00:00Z", closed_at: T("2026-07-02") });
  await s.endRole({ ...role, valid_to: "2026-07-01T00:00:00Z", closed_at: T("2026-07-02") });
  check("a role ends on a date; as known before that was recorded it was still held", early.reason === "invalid" && (await roles("2026-07-05", "2026-12-01")).join() === "sequencer_operator"
    && (await roles("2026-06-30", "2026-12-01")).length === 2 && (await roles("2026-07-05", "2026-07-01")).length === 2 && (await s.addRole({ ...role, valid_from: "2026-09-01T00:00:00Z" }, prov("2026-09-02T00:00:00Z"))).action === "recorded");

  // The tables hold the rules on their own.
  const msg = async (sql) => { try { await db.prepare(sql).run(); return "accepted"; } catch (e) { return String(e.message); } };
  const guards = [];
  for (const [t, edit] of [["registry_entity_roles", "recorded_by = 'other'"], ["registry_attributions", "confidence = 'high'"], ["registry_attribution_events", "reason = 'other'"]]) {
    for (const [op, sql] of [["delete", `DELETE FROM ${t}`], ["edit", `UPDATE ${t} SET ${edit}`], ["replace", `INSERT OR REPLACE INTO ${t} SELECT * FROM ${t} LIMIT 1`]]) {
      const r = await msg(sql);
      if (!r.includes(`${t}: `)) guards.push([t, op, r]);
    }
  }
  check("every table refuses delete, edit and replace with its own message", guards.length === 0, guards);
  const open = "role = 'staking_operator' AND valid_to IS NULL";
  const half = [await msg(`UPDATE registry_entity_roles SET valid_to = valid_from + 1 WHERE ${open}`), await msg(`UPDATE registry_entity_roles SET valid_to = valid_from + 1, closed_at = recorded_at - 1 WHERE ${open}`)];
  const trg = (await db.prepare("SELECT sql FROM sqlite_master WHERE name = 'trg_registry_entity_roles_one_open'").first()).sql;
  await db.prepare("DROP TRIGGER trg_registry_entity_roles_one_open").run();
  const c0 = "entity_id, role, valid_from, source_ref, observed_at, recorded_at, recorded_by, evidence_locator";
  const twice = await msg(`INSERT INTO registry_entity_roles (${c0}) SELECT ${c0} FROM registry_entity_roles WHERE ${open}`);
  await db.prepare(trg).run();
  check("a role is closed with both dates, not before it was recorded, and the index alone refuses a second open row", half.every((x) => /CHECK constraint/.test(x)) && /UNIQUE constraint/.test(twice), [half, twice]);
  // Old evidence of an ended role
  const pool = { ...role, role: "mining_pool" };
  await s.addRole(pool, prov(rec));
  await s.endRole({ ...pool, valid_to: "2026-07-01T00:00:00Z", closed_at: T("2026-07-02") });
  const again = [await s.addRole(pool, prov("2026-08-01T00:00:00Z")), await s.addRole({ ...pool, valid_from: "2026-06-30T23:59:59Z" }, prov("2026-08-01T00:00:00Z"))];
  check("evidence from before a role ended never opens it again", again.every((r) => !r.ok && r.reason === "role_ended_after_this_date") && !(await roles("2026-08-02", "2026-08-02")).includes("mining_pool"), again);
  const onward = await s.addRole({ ...pool, valid_from: "2026-07-01T00:00:00Z" }, prov("2026-08-01T00:00:00Z"));
  const ended = (from, to) => msg(`INSERT INTO registry_entity_roles (valid_to, closed_at, ${c0}) SELECT ${to}, recorded_at, entity_id, role, ${from}, source_ref, observed_at, recorded_at, recorded_by, evidence_locator FROM registry_entity_roles WHERE role = 'mining_pool' AND valid_to IS NULL`);
  const inOpen = await ended("valid_from", "valid_from + 1");
  check("a period inserted already ended cannot overlap the open one", inOpen.includes("registry_entity_roles: overlaps the open row"), inOpen);
  check("a role can start again from the date it ended", onward.action === "recorded", onward);
  const raw = (over) => { const v = { attribution_id: "'atr_" + "0".repeat(64) + "'", ...over }; const c = ["attribution_id", "network_id", "participant_kind", "participant", "entity_id", "level", "method", "confidence", "source_id", "reviewed_by", "valid_from", "valid_to", "source_ref", "observed_at", "recorded_at", "recorded_by", "evidence_locator", "evidence_hash"];
    return msg(`INSERT INTO registry_attributions (${c.join(",")}) SELECT ${c.map((x) => v[x] ?? x).join(",")} FROM registry_attributions WHERE attribution_id = '${k3}'`); };
  const refused = await Promise.all([{ method: "NULL" }, { confidence: "NULL" }, { source_id: "''" }, { valid_from: "NULL" }, { method: "'steward_reviewed'" }, { participant_kind: "'wallet'" }, { valid_to: "valid_from" }, { source_ref: "''" }, { evidence_locator: "''" }].map(raw));
  check("SQL alone refuses a row without method, confidence, source, validity or reviewer, and any wallet", refused.every((x) => /constraint/i.test(x)), refused);
}

where = "shim: ";
await scenario(new D1(path.join(H.ROOT, "migrations")));

const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const mf = new Miniflare(convertV4MiniflareOptions({
  cf: false, name: "attribution", modules: true,
  script: "export default { fetch() { return new Response('attribution'); } };",
  compatibilityDate: H.readProdConfig().compatibility_date,
  d1Databases: { HEALTH_DB: "attribution" },
  outboundService: () => new Response("outbound disabled", { status: 503 }),
}));
where = "workerd: ";
try {
  await mf.ready;
  const db = await mf.getD1Database("HEALTH_DB");
  const m = await H.applyMigrations(db, H.migrationFiles());
  check(`every migration applies on workerd D1 (${m.applied.length})`, !m.failedAt, m);
  await scenario(db);
} finally {
  await mf.dispose();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
