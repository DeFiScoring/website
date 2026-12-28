/* Public directory read projection, /api/v1 (#157).
 *
 * Drives worker/handlers/v1/assets.js directly (router registration is a
 * coordinated follow-up through #200) over a synthetic registry: the
 * #152 lifecycle fixtures replayed through applyEvent, inclusion decisions
 * from #153, and generated assets for pagination and measurement.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { handleV1Directory } from "../worker/handlers/v1/assets.js";
import { DATA_STATUS, decodeCursor } from "../worker/lib/read-envelope.js";
import { applyEvent, mintRegistryId, withdrawDeployment, resolveContract } from "../worker/lib/registry-lifecycle.js";
import { submitRequest, stewardAction } from "../worker/lib/corrections.js";
import { createAsset, createEntity, addRelationship, addName, closeRow } from "../worker/lib/registry.js";
import { recordDecision, evaluate } from "../worker/lib/inclusion.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const SCHEMA = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/schemas/read-api-v1.schema.json"), "utf8"));
const FX = Object.fromEntries(fs.readdirSync(path.join(root, "test/fixtures/registry-lifecycle")).filter((f) => f.endsWith(".json"))
  .map((f) => { const j = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/registry-lifecycle", f), "utf8")); return [j.name, j]; }));
const DAY = 86400000;
const T0 = 1700000000000;
const NOW = T0 + 30 * DAY;
const MIG = path.join(root, "migrations");

/* ---------- a tiny validator for the schema subset the contract uses ---------- */
function validate(schema, v, at = "$", errs = []) {
  if (schema.$ref) return validate(SCHEMA.$defs[schema.$ref.split("/").pop()], v, at, errs);
  if (schema.allOf) for (const s of schema.allOf) validate(s, v, at, errs);
  if (schema.oneOf) {
    const matched = schema.oneOf.filter((s) => validate(s, v, at, []).length === 0).length;
    if (matched !== 1) errs.push(`${at}: ${matched} of ${schema.oneOf.length} oneOf schemas matched`);
  }
  if (schema.not && validate(schema.not, v, at, []).length === 0) errs.push(`${at}: matched not`);
  if (schema.type) {
    const types = [].concat(schema.type);
    const t = v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;
    const ok = types.includes(t) || (t === "integer" && types.includes("number"));
    if (!ok) { errs.push(`${at}: ${t} not ${types}`); return errs; }
  }
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${at}: ${JSON.stringify(v)} not in enum`);
  if (schema.pattern && typeof v === "string" && !new RegExp(schema.pattern).test(v)) errs.push(`${at}: ${v} !~ ${schema.pattern}`);
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const k of schema.required || []) if (!(k in v)) errs.push(`${at}: missing ${k}`);
    for (const [k, s] of Object.entries(schema.properties || {})) if (k in v) validate(s, v[k], `${at}.${k}`, errs);
    if (schema.additionalProperties === false) for (const k of Object.keys(v)) if (!(k in (schema.properties || {}))) errs.push(`${at}: extra ${k}`);
    else if (typeof schema.additionalProperties === "object") for (const [k, x] of Object.entries(v)) if (!(k in (schema.properties || {}))) validate(schema.additionalProperties, x, `${at}.${k}`, errs);
  }
  if (Array.isArray(v) && schema.items) v.forEach((x, i) => validate(schema.items, x, `${at}[${i}]`, errs));
  return errs;
}
const def = (n) => ({ $ref: `#/$defs/${n}` });

/* ---------- harness ---------- */
const prov = (t, tag) => ({ sourceRef: "steward", observedAt: t, recordedAt: t + 1000, recordedBy: "steward:fixture", evidenceLocator: `fixture:read-api-v1#${tag}` });
async function get(db, url, { now = NOW, headers = {}, method = "GET", withheldFields, counter } = {}) {
  const req = new Request("https://defiscoring.test" + url, { method, headers });
  const env = { HEALTH_DB: counter ? counter(db) : db };
  const res = await handleV1Directory(req, env, { now: () => now, withheldFields });
  if (!res) return null;
  const text = res.status === 304 ? "" : await res.text();
  return { status: res.status, headers: res.headers, text, body: text ? JSON.parse(text) : null };
}
const good = (o = {}) => ({ identity: "resolved", class: "protocol_token", independent_sources: 3, supply_attributable: true,
  data_age_s: 3600, duplicate_of: null, licence_restricted: false, symbol: "TKN", name: "Token", ...o });

async function seeded() {
  const db = new D1(MIG);
  for (const n of ["01-ticker-collision", "02-contract-migration", "03-redenomination", "04-delisting"]) {
    for (const e of FX[n].events) { const r = await applyEvent(db, e); if (!["applied", "no-op"].includes(r.status)) throw new Error(`${n}: ${JSON.stringify(r)}`); }
  }
  const A1 = FX["01-ticker-collision"].ids.A, B1 = FX["01-ticker-collision"].ids.B, A2 = FX["02-contract-migration"].ids.A;
  const s = (id) => ({ subject_type: "asset", subject_id: id });
  await recordDecision(db, { subject: s(A1), result: evaluate(good()), decided_at: T0 + DAY, decided_by: "job:fixture", class: "protocol_token", chains: ["eip155:1"] });
  await recordDecision(db, { subject: s(B1), result: evaluate(good({ supply_attributable: false })), decided_at: T0 + DAY, decided_by: "job:fixture", class: "protocol_token", chains: [] });
  await recordDecision(db, { subject: s(A2), result: evaluate(good({ symbol: "ETH", name: "Visit eth-claim.com to claim", independent_sources: 0 })), decided_at: T0 + DAY, decided_by: "job:fixture", class: "protocol_token", chains: ["eip155:990001"] });
  // An issuer entity linked to A1.
  const E = await mintRegistryId(db, "entity");
  await createEntity(db, { id: E, kind: "issuer", validFrom: T0 }, prov(T0, "e1"), { reason: "issuer", eventKey: "rapi:e1" });
  await addName(db, { subjectId: E, nameKind: "legal_name", value: "Fixture Issuer Ltd", validFrom: T0 }, prov(T0, "e2"), { reason: "name", eventKey: "rapi:e2" });
  await addRelationship(db, { kind: "issued_by", fromId: A1, toId: E, validFrom: T0 }, prov(T0, "e3"), { reason: "issuer link", eventKey: "rapi:e3" });
  return { db, A1, B1, A2, E };
}

/* ---------- routing, method, availability ---------- */
{
  const db = new D1(MIG);
  check("paths outside /api/v1 directory fall through (null)", (await get(db, "/api/score/aave")) === null && (await get(db, "/api/v1/unknown")) === null);
  const r = await get(db, "/api/v1/assets", { method: "POST" });
  check("non-GET is 405 with an error envelope", r.status === 405 && r.body.status === "error");
  const e = await get(db, "/api/v1/assets");
  check("empty registry → 200, data [], status empty", e.status === 200 && Array.isArray(e.body.data) && e.body.data.length === 0 && e.body.status === "empty", e.body);
  check("…with zero counts stated, not omitted", e.body.meta.coverage.catalogued === 0 && e.body.meta.coverage.matched === 0);
  const broken = { prepare() { throw new Error("D1_ERROR: network"); } };
  const u = await handleV1Directory(new Request("https://x.test/api/v1/assets"), { HEALTH_DB: broken }, { now: () => NOW });
  const ub = await u.json();
  check("D1 failure → 503 status unavailable (distinct from empty)", u.status === 503 && ub.status === "unavailable" && u.headers.get("cache-control") === "no-store", ub);
  const noDb = await handleV1Directory(new Request("https://x.test/api/v1/assets"), {}, { now: () => NOW });
  check("no database binding → 503", noDb.status === 503);
  const src = fs.readFileSync(path.join(root, "worker/handlers/v1/assets.js"), "utf8");
  check("public reads: the handler reads no cookie, session or key", !/cookie|authorization|x-api-key|session/i.test(src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")));
}

const { db, A1, B1, A2, E } = await seeded();

/* ---------- list, coverage, schema ---------- */
const list = await get(db, "/api/v1/assets");
{
  check("list: 200 populated", list.status === 200 && list.body.status === "populated", list.body.status);
  const errs = validate(def("envelope"), list.body);
  list.body.data.forEach((it, i) => validate(def("directoryItem"), it, `data[${i}]`, errs));
  check("list envelope and every item validate against the schema", errs.length === 0, errs);
  const c = list.body.meta.coverage;
  check("coverage counts reconcile: included + unranked + excluded + pending = matched", c.included + c.unranked + c.excluded + c.pending === c.matched && c.matched === list.body.data.length, c);
  check("coverage says 'catalogue', never 'all assets'", c.scope === "catalogue" && /not of every asset/.test(c.wording));
  const st = Object.fromEntries(list.body.data.map((x) => [x.id, x.status]));
  check("item status follows the inclusion decision", st[A1] === "active" && st[B1] === "unranked" && st[A2] === "excluded", st);
  const redenominated = FX["03-redenomination"].ids.A;
  check("a subject retired before as_of is not listed as current", !(redenominated in st));
  const nullsOk = list.body.data.every((it) => ["ticker", "display_name", "class", "inclusion"].every((k) => it[k] !== null || it.null_reasons[k]));
  check("every null field carries a reason", nullsOk);
  check("no item field is numeric 0 standing for unknown", list.body.data.every((it) => !Object.values(it).some((v) => v === 0)));
  check("each item carries subject, status, as_of and provenance", list.body.data.every((it) => it.subject && it.status && it.as_of && it.provenance.length >= 1));
}

/* ---------- list and detail agree at one instant (S04-N22) ---------- */
{
  const at = NOW - DAY;
  const asOf = new Date(at).toISOString();
  const l = await get(db, `/api/v1/assets?as_of=${encodeURIComponent(asOf)}`);
  const pairs = [];
  for (const it of l.body.data) {
    const d = await get(db, `/api/v1/assets/${it.id}?as_of=${encodeURIComponent(asOf)}`);
    pairs.push({ id: it.id, list: { status: it.status, inc: it.inclusion?.decision ?? null, pv: it.inclusion?.policy_version ?? null, as_of: it.as_of },
      detail: { status: d.body.data.status, inc: d.body.data.inclusion?.decision ?? null, pv: d.body.data.inclusion?.policy_version ?? null, as_of: d.body.data.as_of } });
  }
  check("list and detail at the same as_of agree on status, inclusion decision, policy version and as_of for every subject",
    pairs.length >= 3 && pairs.every((p) => JSON.stringify(p.list) === JSON.stringify(p.detail)), pairs.filter((p) => JSON.stringify(p.list) !== JSON.stringify(p.detail)));
  check("…and every decided subject names the policy version the envelope states", pairs.every((p) => p.list.pv === null || p.list.pv === l.body.meta.policy_version || p.list.pv === l.body.meta.policyVersion), { meta: l.body.meta, pvs: pairs.map((p) => p.list.pv) });
  check("…the included status is the one the inclusion decision gives (active ⇔ included)",
    pairs.every((p) => (p.list.inc === "included") === (p.list.status === "active")), pairs);
}

/* ---------- detail, tombstones, as_of ---------- */
{
  const d = await get(db, `/api/v1/assets/${A1}`);
  const errs = validate(def("envelope"), d.body); validate(def("directoryItem"), d.body.data, "data", errs);
  check("detail validates; issuer, facets, relationships, inclusion present", errs.length === 0 && d.body.data.issuer?.id === E &&
    d.body.data.control_facets.length === 4 && d.body.data.relationships.some((r) => r.kind === "issued_by") && d.body.data.classification_url === "/methodology/#classification", { errs, data: d.body.data });
  check("detail links the corrections policy and log, marker none", d.body.data.corrections?.marker === "none" &&
    d.body.data.corrections.policy_url === "/methodology/corrections/" && d.body.data.corrections.log === `/api/v1/assets/${A1}/corrections`, d.body.data.corrections);
  const R3 = FX["03-redenomination"].ids;
  const t = await get(db, `/api/v1/assets/${R3.A}`);
  const terrs = validate(def("tombstone"), t.body.data);
  check("a redenominated id is a 200 tombstone with a successor link, never 404", t.status === 200 && t.body.data.status === "tombstoned" &&
    t.body.data.tombstone.successors.includes(R3.S) && t.body.data.tombstone.successor_links[0] === `/api/v1/assets/${R3.S}` && terrs.length === 0, { t: t.body.data, terrs });
  const before = await get(db, `/api/v1/assets/${R3.A}?as_of=${T0 + DAY}`);
  check("…and as of before the redenomination it is the live asset", before.status === 200 && before.body.data.status !== "tombstoned");
  const dl = await get(db, `/api/v1/assets/${FX["04-delisting"].ids.A}`);
  check("a delisted id is a 200, never 404", dl.status === 200 && ["delisted", "tombstoned"].includes(dl.body.data.status), dl.body.data?.status);
  const R2 = FX["02-contract-migration"].ids;
  const old = await get(db, `/api/v1/assets/${R2.A}?as_of=${T0 + DAY}`);
  const now = await get(db, `/api/v1/assets/${R2.A}`);
  const addr = (r) => r.body.data.deployments.map((x) => x.address.toLowerCase());
  check("as_of before a contract migration returns the old deployment", addr(old).includes(R2.C1.toLowerCase()) && !addr(old).includes(R2.C2.toLowerCase()), addr(old));
  check("…and now returns the new one", addr(now).includes(R2.C2.toLowerCase()), addr(now));
  check("as_of alone is not immutable (a later correction may change it): short cache, like a current read",
    old.headers.get("cache-control").includes("max-age=60") && now.headers.get("cache-control").includes("max-age=60"), old.headers.get("cache-control"));
  const bad = await get(db, "/api/v1/assets/not-an-id");
  check("a malformed id is 400 invalid_id", bad.status === 400 && bad.body.data.error.code === "invalid_id");
  const never = await get(db, "/api/v1/assets/ast_00000000000000000000000000");
  check("a well-formed id never issued is 404 (only that case)", never.status === 404 && never.body.data.error.code === "not_found");
  const badAsOf = await get(db, "/api/v1/assets?as_of=yesterday");
  check("an invalid as_of is 400 invalid_as_of", badAsOf.status === 400 && badAsOf.body.data.error.code === "invalid_as_of");
}

/* ---------- resolve ---------- */
{
  const amb = await get(db, `/api/v1/resolve?ticker=abc&as_of=${T0 + 1.5 * DAY}`);
  check("duplicate ticker → ambiguous with both candidates and no single subject", amb.body.data.resolution === "ambiguous" &&
    amb.body.data.candidates.length === 2 && amb.body.data.subject_id === null && validate(def("resolution"), amb.body.data).length === 0, amb.body.data);
  const one = await get(db, `/api/v1/resolve?ticker=abc`);
  check("after the rename the ticker resolves to one subject", one.body.data.resolution === "resolved" && one.body.data.subject_id === B1, one.body.data);
  const R2 = FX["02-contract-migration"].ids;
  const oldC = await get(db, `/api/v1/resolve?chain=eip155:${R2.CHAIN}&address=${R2.C1}`);
  check("the migrated-away contract resolves as tombstoned to its asset", ["tombstoned", "resolved-historical"].includes(oldC.body.data.resolution) && oldC.body.data.candidates[0]?.id === R2.A, oldC.body.data);
  const newC = await get(db, `/api/v1/resolve?chain=eip155:${R2.CHAIN}&address=${R2.C2.toUpperCase().replace("0X", "0x")}`);
  check("the current contract resolves (any address case)", newC.body.data.resolution === "resolved" && newC.body.data.subject_id === R2.A, newC.body.data);
  const nf = await get(db, "/api/v1/resolve?ticker=NOPE");
  check("unknown ticker → not-found, 200", nf.status === 200 && nf.body.data.resolution === "not-found");
  const none = await get(db, "/api/v1/resolve");
  check("resolve without a key is 400", none.status === 400);
  const M4 = FX["04-delisting"].events.find((e) => e.op === "add-mapping").args;
  const pm = await get(db, `/api/v1/resolve?provider=${M4.provider}&provider_id=${encodeURIComponent(M4.providerId)}&as_of=${T0 + 0.5 * DAY}`);
  check("provider id resolves through a mapping valid at as_of", pm.body.data.resolution === "resolved" && pm.body.data.subject_id === FX["04-delisting"].ids.A, pm.body.data);
  const pmNow = await get(db, `/api/v1/resolve?provider=${M4.provider}&provider_id=${encodeURIComponent(M4.providerId)}`);
  check("…and not after the delisting closed it", pmNow.body.data.resolution === "not-found", pmNow.body.data);
}

/* ---------- excluded queue, entity, change feed ---------- */
{
  const x = await get(db, "/api/v1/excluded");
  const ids = x.body.data.map((r) => r.subject.subject_id);
  check("excluded queue lists excluded and unranked with reasons", ids.includes(A2) && ids.includes(B1) && x.body.data.every((r) => r.reasons.length >= 1), x.body.data);
  const c = x.body.meta.coverage;
  check("queue counts reconcile to the catalogue", c.included + c.unranked + c.excluded + c.pending === c.catalogued, c);
  check("excluded queue states how many matched its filters, with the catalogue wording (#157)",
    c.matched === x.body.data.length && c.scope === "catalogue" && /not of every asset/.test(c.wording), c);
  const xf = await get(db, "/api/v1/excluded?reason=no-such-reason");
  check("…and a filter matching nothing says matched 0 while the queue totals stay stated",
    xf.body.meta.coverage.matched === 0 && xf.body.data.length === 0 && xf.body.meta.coverage.catalogued === c.catalogued, xf.body.meta.coverage);
  const en = await get(db, `/api/v1/entities/${E}`);
  check("entity read lists its linked assets", en.status === 200 && en.body.data.kind === "issuer" && en.body.data.assets.some((a) => a.id === A1 && a.relationship === "issued_by") && en.body.data.legal_name === "Fixture Issuer Ltd", en.body.data);
  const notEnt = await get(db, `/api/v1/entities/${A1}`);
  check("an asset id at /entities is 400", notEnt.status === 400);
  let next = "/api/v1/registry/changes?limit=5", seen = [], pages = 0;
  while (next && pages < 50) { const r = await get(db, next); seen.push(...r.body.data.map((e) => e.seq)); next = r.body.links.next; pages++; }
  const total = db.db.prepare("SELECT COUNT(*) n FROM registry_events").get().n;
  check("change feed pages over every event exactly once", seen.length === total && new Set(seen).size === total && pages > 1, { seen: seen.length, total });
  const since = await get(db, `/api/v1/registry/changes?since=${T0 + 2 * DAY}`);
  // Each list item dates and sources itself; the lists link the policy (#153, #157).
  check("excluded items carry as_of, provenance and the under-review mark, with no person's id", x.body.data.every((r) => r.as_of === x.body.meta.as_of && r.under_review === false
    && r.provenance.length === 1 && r.provenance[0].source_ref === `inclusion-policy/${r.policy_version}` && r.provenance[0].recorded_at === r.decided_at) && !x.text.includes("job:fixture"), x.body.data);
  check("the queue and the directory link the inclusion policy", c.inclusion_policy_url === "/methodology/inclusion-policy/" && (await get(db, "/api/v1/assets")).body.meta.coverage.inclusion_policy_url === c.inclusion_policy_url);
  const before = await get(db, `/api/v1/excluded?as_of=${T0 + DAY - 1}`), then = await get(db, `/api/v1/excluded?as_of=${T0 + DAY}`), unknown = await get(db, `/api/v1/excluded?as_of=${T0 + 2 * DAY}&known_at=${T0 + DAY - 1}`);
  check("?as_of= before any decision: an empty queue, every subject of that time pending", before.status === 200 && before.body.data.length === 0 && before.body.meta.coverage.pending === before.body.meta.coverage.catalogued && before.body.meta.coverage.catalogued > 0, before.body);
  check("…from the decision on, the queue lists it, and the counts reconcile", then.body.data.some((r) => r.subject.subject_id === A2) && (({ included, unranked, excluded, pending, catalogued }) => included + unranked + excluded + pending === catalogued)(then.body.meta.coverage), then.body.meta.coverage);
  check("…and a decision not yet known is not listed", unknown.body.data.length === 0, unknown.body.data);
  const feed = await get(db, "/api/v1/registry/changes?limit=3");
  check("change items carry as_of and provenance; the feed counts the events and subjects of all pages", feed.body.data.length === 3 && feed.body.data.every((e) => e.as_of === feed.body.meta.as_of && e.provenance[0].source_ref && e.provenance[0].evidence_locator === e.evidence_locator)
    && feed.body.meta.coverage.matched_events === total && feed.body.meta.coverage.matched_subjects === db.db.prepare("SELECT COUNT(DISTINCT subject_id) n FROM registry_events").get().n, feed.body.meta.coverage);
  const eff = async (at) => (await get(db, `/api/v1/registry/changes?limit=200${at == null ? "" : `&as_of=${at}`}`)).body.data;
  const every = await eff(), cut = T0 + DAY, early = await eff(cut);
  check("?as_of= keeps exactly the changes in effect by then", early.length > 0 && early.length < every.length && early.map((e) => e.seq).join() === every.filter((e) => Date.parse(e.effective_at) <= cut).map((e) => e.seq).join(), [early.length, every.length]);
  const fb = (await get(db, "/api/v1/registry/changes?as_of=never")).status;
  check("a date that is not one is refused", fb === 400, fb);
  check("?since= returns only later events", since.body.data.every((e) => Date.parse(e.recorded_at) > T0 + 2 * DAY) && since.body.data.length > 0);
}

/* ---------- licence withholding, ETag ---------- */
{
  const R2 = FX["02-contract-migration"].ids;
  const w = await get(db, `/api/v1/assets/${R2.A}`, { withheldFields: ["deployments.decimals", "display_name"] });
  check("a non-redistributable field is null with reason licence", w.body.data.deployments.every((d) => d.decimals === null) &&
    w.body.data.null_reasons["deployments.decimals"] === "licence" && w.body.data.display_name === null && w.body.data.null_reasons.display_name === "licence", w.body.data);
  const a = await get(db, `/api/v1/assets/${A1}`, { now: NOW });
  const b = await get(db, `/api/v1/assets/${A1}`, { now: NOW });
  check("same read → same ETag (generated_at excluded)", a.headers.get("etag") && a.headers.get("etag") === b.headers.get("etag"));
  const nm = await get(db, `/api/v1/assets/${A1}`, { headers: { "if-none-match": a.headers.get("etag") } });
  check("If-None-Match with the ETag → 304", nm.status === 304);
}

/* ---------- #119 vocabulary ---------- */
{
  const p = path.join(root, "worker/lib/data-status.js");
  if (fs.existsSync(p)) {
    const m = await import(p);
    const words = Object.values(m.DATA_STATUS || m.STATUS || {}).filter((x) => typeof x === "string");
    check("#119 status words match worker/lib/data-status.js", DATA_STATUS.every((w) => words.includes(w)), words);
  } else {
    check("#119 status words pinned (data-status.js not on this base yet)", DATA_STATUS.length === 9 && DATA_STATUS.includes("observed_zero"));
  }
}

/* ---------- pagination with a mid-walk insert; size and statements for #114 ---------- */
async function bulk(n) {
  const d = new D1(MIG);
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = await mintRegistryId(d, "asset");
    await createAsset(d, { id, status: "active", validFrom: T0 }, prov(T0 + i, `b${i}`), { reason: "bulk", eventKey: `rapi:b${i}` });
    await addName(d, { subjectId: id, nameKind: "ticker", value: `T${i}`, validFrom: T0 }, prov(T0 + i, `n${i}`), { reason: "ticker", eventKey: `rapi:n${i}` });
    ids.push(id);
  }
  return { d, ids };
}
{
  const { d, ids } = await bulk(30);
  let next = "/api/v1/assets?limit=7", seen = [], first = true, pages = 0;
  while (next && pages < 20) {
    const r = await get(d, next);
    seen.push(...r.body.data.map((x) => x.id));
    if (first) {
      first = false;
      const late = await mintRegistryId(d, "asset");
      await createAsset(d, { id: late, status: "active", validFrom: T0 }, { ...prov(T0, "late"), recordedAt: NOW + 5 }, { reason: "late", eventKey: "rapi:late" });
      ids.push(late);
    }
    next = r.body.links.next; pages++;
  }
  check("pagination visits each of 30 assets exactly once while one is inserted mid-walk", seen.length === 30 && new Set(seen).size === 30 && pages === 5, { n: seen.length, pages });
  check("the cursor pins known_at, so the mid-walk insert is not in this walk", !seen.includes(ids[30]));
  const c = decodeCursor(new URL("https://x" + (await get(d, "/api/v1/assets?limit=7")).body.links.next).searchParams.get("cursor"));
  check("the cursor carries after, as_of and known_at", c && c.known_at === NOW && c.as_of === NOW);
  const bc = await get(d, "/api/v1/assets?cursor=@@@");
  check("a corrupt cursor is 400 invalid_cursor", bc.status === 400 && bc.body.data.error.code === "invalid_cursor");
}
const measured = {};
for (const n of [25, 100]) {
  const { d } = await bulk(n);
  let statements = 0;
  const counter = (inner) => ({ prepare(sql) { statements++; return inner.prepare(sql); }, batch: (s) => inner.batch(s) });
  const t0 = performance.now();
  const r = await get(d, `/api/v1/assets?limit=${n}`, { counter });
  const ms = Math.round((performance.now() - t0) * 10) / 10;
  const one = await get(d, `/api/v1/assets/${r.body.data[0].id}`, { counter: (x) => x });
  measured[n] = { list_bytes: Buffer.byteLength(r.text), list_statements: statements, list_ms_node_sqlite: ms, detail_bytes: Buffer.byteLength(one.text) };
  // The batched list path must project exactly what the per-subject detail path does.
  let diffs = 0;
  for (const it of r.body.data) {
    const det = (await get(d, `/api/v1/assets/${it.id}`)).body.data;
    for (const k of Object.keys(it)) {
      if (k === "null_reasons") { for (const [f, why] of Object.entries(it[k])) if (det[k][f] !== why) diffs++; continue; }
      if (JSON.stringify(it[k]) !== JSON.stringify(det[k])) diffs++;
    }
  }
  measured[n].list_vs_detail_field_diffs = diffs;
}
console.log("MEASURE (#114)", JSON.stringify(measured));
/* ---------- the table check does not read the schema (#157) ---------- */
{
  const { d, ids } = await bulk(2);
  const sql = [];
  const counter = (inner) => ({ prepare(q) { sql.push(q); return inner.prepare(q); }, batch: (s) => inner.batch(s) });
  const st = [];
  for (const u of ["/api/v1/assets?limit=2", `/api/v1/assets/${ids[0]}`, "/api/v1/resolve?ticker=T1"]) st.push((await get(d, u, { counter })).status);
  check("no public registry read asks sqlite_master, which D1 bills as a scan of the whole schema", st.every((x) => x === 200) && sql.length > 0 && !sql.some((q) => /sqlite_master|sqlite_schema/i.test(q)), { st, bad: sql.filter((q) => /sqlite_/i.test(q)) });
  const { registryAvailable, REGISTRY_TABLES } = await import("../worker/lib/registry.js");
  const gone = [];
  for (const t of REGISTRY_TABLES) { const x = new D1(MIG); x.db.exec(`PRAGMA foreign_keys = OFF; DROP TABLE ${t}`); if (await registryAvailable(x)) gone.push(t); }
  check("the registry counts as unavailable when any one of its tables is missing", (await registryAvailable(d)) === true && gone.length === 0, gone);
}
check("list statements are constant in catalogue size (batched, #157)", measured[25].list_statements === measured[100].list_statements && measured[100].list_statements <= 8, measured);
check("batched list items equal the per-subject detail projection, field for field", measured[25].list_vs_detail_field_diffs === 0 && measured[100].list_vs_detail_field_diffs === 0, measured);

/* ---------- bitemporal acceptance: tombstones, aliases, known_at (S04-011, S04-012, S04-035) ---------- */
{
  const kdb = new D1(MIG);
  for (const n of ["01-ticker-collision", "03-redenomination", "08-correction"]) for (const e of FX[n].events) await applyEvent(kdb, e);
  const R3 = FX["03-redenomination"].ids, R1 = FX["01-ticker-collision"].ids, R8 = FX["08-correction"].ids;
  const g = (u) => get(kdb, u);

  // S04-011: a tombstone ends current visibility but keeps historical lookup.
  const cur = await g(`/api/v1/assets/${R3.A}`);
  const past = await g(`/api/v1/assets/${R3.A}?as_of=${T0 + DAY}`);
  check("S04-011: currently the redenominated asset is a tombstone pointing at its successor",
    cur.body.data.tombstone?.reason === "redenominated" && cur.body.data.tombstone.successor === R3.S && !cur.body.data.deployments?.length, cur.body.data);
  check("S04-011: as of before the redenomination it is an ordinary record with its deployment",
    !past.body.data.tombstone && past.body.data.deployments?.some((d) => d.id === R3.D1), past.body.data);
  const listNow = (await g("/api/v1/assets?limit=100")).body.data.map((x) => x.id ?? x.subject?.subject_id);
  const listPast = (await g(`/api/v1/assets?limit=100&as_of=${T0 + DAY}`)).body.data.map((x) => x.id ?? x.subject?.subject_id);
  check("S04-011: the directory list drops it now and lists it as of the earlier date", !listNow.includes(R3.A) && listPast.includes(R3.A), { listNow, listPast });

  // S04-012: a ticker resolved at two dates, with no later value leaking backwards.
  const early = await g(`/api/v1/resolve?ticker=ABC&as_of=${T0 + 0.5 * DAY}`);
  const late = await g(`/api/v1/resolve?ticker=ABC&as_of=${T0 + 4 * DAY}`);
  check("S04-012: early, the ticker resolves to A only (B's later 'abc' does not leak back)", early.body.data.resolution === "resolved" && early.body.data.subject_id === R1.A, early.body.data);
  check("S04-012: later, after A renamed away, it resolves to B", late.body.data.resolution === "resolved" && late.body.data.subject_id === R1.B, late.body.data);
  const aEarly = await g(`/api/v1/assets/${R1.A}?as_of=${T0 + 0.5 * DAY}`);
  check("S04-012: A's record at the early date shows ABC, not its later XYZ", aEarly.body.data.ticker === "ABC", aEarly.body.data.ticker);

  // known_at: what was published before a correction was recorded is reproducible.
  const ev = FX["08-correction"].events.find((e) => e.op === "correct");
  const at = T0 + DAY;
  const before = await g(`/api/v1/assets/${R8.A}?as_of=${at}&known_at=${ev.prov.recordedAt - 1}`);
  const after = await g(`/api/v1/assets/${R8.A}?as_of=${at}&known_at=${ev.prov.recordedAt}`);
  const asOfOnly = await g(`/api/v1/assets/${R8.A}?as_of=${at}`);
  check("S04-035: as of T, known before the correction: the published wrong value", before.body.data.ticker === "WRNG", before.body.data.ticker);
  check("S04-035: as of T, known after it (or now): the corrected value", after.body.data.ticker === "RIGHT" && asOfOnly.body.data.ticker === "RIGHT");
  check("a read pinned on both axes is cached for five minutes; envelope states known_at",
    before.headers.get("cache-control") === "public, max-age=300, must-revalidate" && before.body.meta.known_at === new Date(ev.prov.recordedAt - 1).toISOString(), { cc: before.headers.get("cache-control"), meta: before.body.meta });
  const res = await g(`/api/v1/resolve?ticker=WRNG&as_of=${at}&known_at=${ev.prov.recordedAt - 1}`);
  check("resolve honours known_at too", res.body.data.resolution === "resolved" && res.body.data.subject_id === R8.A, res.body.data);
  check("a malformed known_at is a typed 400", (await g(`/api/v1/assets/${R8.A}?known_at=yesterday`)).status === 400);
  check("a future known_at is clamped to now", (await g(`/api/v1/assets/${R8.A}?known_at=${NOW + 100 * DAY}`)).body.meta.known_at === new Date(NOW).toISOString());
}

/* ---------- the lifecycle that held at as_of, not the current one (#152, #157) ---------- */
{
  const { db } = await seeded();
  const id = FX["04-delisting"].ids.A, ev = FX["04-delisting"].events.find((e) => e.op === "delist");
  const at = ev.args.effectiveAt, rec = ev.prov.recordedAt;
  const read = async (q) => {
    const d = (await get(db, `/api/v1/assets/${id}?${q}`)).body.data;
    const l = (await get(db, `/api/v1/assets?limit=100&${q}`)).body.data.find((x) => x.id === id);
    return [d.lifecycle, d.status, l?.lifecycle, l?.status].join();
  };
  check("a day before its delisting an asset reads active and undecided, in detail and in the list", await read(`as_of=${at - DAY}`) === "active,pending,active,pending", await read(`as_of=${at - DAY}`));
  check("from the delisting on it reads delisted in both", await read(`as_of=${at}`) === "delisted,delisted,delisted,delisted", await read(`as_of=${at}`));
  check("after the delisting, but as known before it was recorded, it reads active in both", await read(`as_of=${at}&known_at=${rec - 1}`) === "active,pending,active,pending", await read(`as_of=${at}&known_at=${rec - 1}`));

  // The corrections marker follows known_at as well.
  const t = NOW - 5 * DAY;
  const q = await submitRequest(db, { subject_id: id, field: "other", claimed_value: "x", evidence_links: ["https://evidence.example.invalid/1"] }, { now: t });
  await stewardAction(db, q.request_id, { actor: "steward:fixture", state: "under-review", disputed: true }, { now: t + DAY });
  const marker = async (k) => (await get(db, `/api/v1/assets/${id}?known_at=${k}`)).body.data.corrections.marker;
  check("the corrections marker is the one known at known_at: none, open, then disputed",
    [await marker(t - 1), await marker(t), await marker(t + DAY)].join() === "none,correction-open,disputed", [await marker(t - 1), await marker(t), await marker(t + DAY)]);
}

/* ---------- what was recorded later does not reach a read of what was known (#149, #157) ---------- */
{
  const kdb = new D1(MIG), H = 3600000;
  const id = await mintRegistryId(kdb, "asset"), E1 = await mintRegistryId(kdb, "entity"), d1 = await mintRegistryId(kdb, "deployment"), d2 = await mintRegistryId(kdb, "deployment");
  const dep = (x, c, over = {}) => ({ id: x, assetId: id, chainNamespace: "eip155", chainReference: "1", assetNamespace: "erc20", assetReference: "0x" + c.repeat(20), decimals: 18, finalized: true, firstSeenRef: "b1", ...over });
  const step = async (key, op, at, args, p = prov(at, key)) => { const r = await applyEvent(kdb, { eventKey: `ak:${key}`, op, reason: "fixture", args: { effectiveAt: at, ...args }, prov: p }); if (r.status !== "applied") throw new Error(key + JSON.stringify(r)); };
  await step("a", "create-asset", T0, { id });
  await step("d1", "add-deployment", T0, { deployment: dep(d1, "1a") });
  await createEntity(kdb, { id: E1, kind: "issuer", validFrom: T0 }, prov(T0, "e"), { reason: "issuer", eventKey: "ak:e" });
  await addRelationship(kdb, { kind: "issued_by", fromId: id, toId: E1, validFrom: T0 }, prov(T0, "r"), { reason: "issuer", eventKey: "ak:r" });
  const at = T0 + DAY, READS = { detail: `/api/v1/assets/${id}`, list: "/api/v1/assets", contract: `/api/v1/resolve?chain=eip155:1&address=0x${"1a".repeat(20)}` };
  const read = async (name, k = at, asOf = at) => (await get(kdb, `${READS[name]}${READS[name].includes("?") ? "&" : "?"}as_of=${asOf}&known_at=${k}`)).body;
  const plain = (b) => { const { generated_at, ...meta } = b.meta; return JSON.stringify({ ...b, meta }); };
  const before = {}; for (const n of Object.keys(READS)) before[n] = plain(await read(n));
  check("as known: before anything else is recorded, the deployment is active and open", JSON.parse(before.detail).data.deployments[0].status === "active" && JSON.parse(before.detail).data.deployments[0].valid_to === null);
  const same = async (after) => { for (const n of Object.keys(READS)) { const b = plain(await read(n)); check(`as known: ${n}, pinned on both times, has the same bytes after ${after}`, b === before[n], b); } };

  // A migration, then the withdrawal of the old contract, then an issuer change and an exclusion, each recorded later.
  await step("m", "migrate-contract", T0 + 5 * DAY, { fromDeploymentId: d1, to: dep(d2, "2b") });
  await same("a migration recorded later");
  const w = await withdrawDeployment(kdb, { deploymentId: d1, effectiveAt: T0 + 6 * DAY }, prov(T0 + 6 * DAY, "w"), { reason: "reorg", eventKey: "ak:w" });
  check("(fixture) the migrated contract is withdrawn a day later", w.status === "applied", w);
  await same("a withdrawal recorded later");
  const edge = kdb.db.prepare("SELECT id FROM registry_relationships WHERE kind = 'issued_by'").get().id;
  await closeRow(kdb, "registry_relationships", edge, { validTo: T0 + 7 * DAY }, prov(T0 + 7 * DAY, "c"), { reason: "issuer left", eventKey: "ak:c" });
  await same("a relationship closed later");
  await recordDecision(kdb, { subject: { subject_type: "asset", subject_id: id }, decided_at: T0 + 8 * DAY, override: { decision: "excluded", reason: "fixture", actor: "steward:f", expires_at: T0 + 12 * DAY } });
  await same("a decision made later");

  // Between the two: the migration is known, the withdrawal is not.
  const mid = T0 + 5 * DAY + H, old = { chainNamespace: "eip155", chainReference: "1", assetNamespace: "erc20", assetReference: "0x" + "1a".repeat(20) };
  const m = (await read("detail", mid)).data.deployments;
  check("as known between the migration and the withdrawal: the old contract, deprecated, with its end date", m.length === 1 && m[0].id === d1 && m[0].status === "deprecated" && m[0].valid_to === new Date(T0 + 5 * DAY).toISOString(), m);
  const c1 = await resolveContract(kdb, old, { asOf: at, knownAt: mid }), c2 = await resolveContract(kdb, old, { asOf: mid, knownAt: mid }), c3 = await resolveContract(kdb, old, { asOf: at, knownAt: T0 + 6 * DAY + 1000 });
  check("…its address resolves for the earlier date, and is retired as deprecated for the later one", c1.status === "resolved-historical" && c1.deployment.status === "deprecated" && c2.status === "tombstoned" && c2.tombstone.reason === "deprecated" && c2.tombstone.successor === d2, [c1, c2]);
  check("…and from the moment the withdrawal is recorded it never held, whatever the date", c3.status === "tombstoned" && c3.tombstone.reason === "withdrawn" && (await read("detail", T0 + 6 * DAY + 1000)).data.deployments.length === 0, c3);

  // ?known_at= alone: a decision made after it is not shown, by any of the three routes.
  const k = T0 + 3 * DAY, only = async (p) => (await get(kdb, `${p}?known_at=${k}`)).body.data;
  const [dt, ls, ex] = [await only(READS.detail), await only(READS.list), await only("/api/v1/excluded")];
  check("known_at alone: a decision made after it is unknown to the detail, the list and the queue", dt.status === "pending" && dt.inclusion === null && ls[0].status === "pending" && ls[0].inclusion === null && ex.length === 0, [dt.inclusion, ls[0].inclusion, ex]);
  const st = async (t) => { const [a, b, c] = [(await get(kdb, `${READS.detail}?as_of=${t}`)).body.data, (await get(kdb, `${READS.list}?as_of=${t}`)).body, (await get(kdb, `/api/v1/excluded?as_of=${t}`)).body]; return [a.status, b.data[0].status, c.data.length, b.meta.coverage.excluded, b.meta.coverage.pending].join(); };
  check("an override holds until it expires, and then the asset is undecided again on all three", await st(T0 + 12 * DAY - 1) === "excluded,excluded,1,1,0" && await st(T0 + 12 * DAY) === "pending,pending,0,0,1", [await st(T0 + 12 * DAY - 1), await st(T0 + 12 * DAY)]);
  const now = (await get(kdb, READS.detail)).body.data;
  check("…which the schema allows: the decision reads pending with reason not-evaluated", now.inclusion.decision === "pending" && now.inclusion.reasons.join() === "not-evaluated" && validate(def("directoryItem"), now).length === 0, [now.inclusion, validate(def("directoryItem"), now)]);
}

/* ---------- a merged asset says so, whichever way it is looked up (#149, #157) ---------- */
{
  const mdb = new D1(MIG), [K, M] = [await mintRegistryId(mdb, "asset"), await mintRegistryId(mdb, "asset")], ref = "0x" + "7c".repeat(20);
  const step = async (key, op, at, args) => { const r = await applyEvent(mdb, { eventKey: `mg:${key}`, op, reason: "fixture", args: { effectiveAt: at, ...args }, prov: prov(at, key) }); if (r.status !== "applied") throw new Error(key + JSON.stringify(r)); };
  for (const id of [K, M]) await step(id, "create-asset", T0, { id });
  await step("d", "add-deployment", T0, { deployment: { id: await mintRegistryId(mdb, "deployment"), assetId: M, chainNamespace: "eip155", chainReference: "1", assetNamespace: "erc20", assetReference: ref, decimals: 18, finalized: true, firstSeenRef: "b1" } });
  await addName(mdb, { subjectId: M, nameKind: "ticker", value: "MRG", validFrom: T0 }, prov(T0, "t"), { reason: "n", eventKey: "mg:t" });
  await addName(mdb, { subjectId: M, nameKind: "display_name", value: "Merged One", validFrom: T0 }, prov(T0, "n"), { reason: "n", eventKey: "mg:n" });
  await step("map", "add-mapping", T0, { provider: "fixture-px", providerId: "m-1", subjectId: M, method: "steward", validFrom: T0 });
  await step("merge", "merge", T0 + 2 * DAY, { survivorId: K, mergedId: M });
  const bad = [], early = [];
  for (const q of ["ticker=MRG", "name=Merged%20One", "provider=fixture-px&provider_id=m-1", `chain=eip155:1&address=${ref}`, `address=${ref}`]) {
    const now = (await get(mdb, `/api/v1/resolve?${q}`)).body.data, then = (await get(mdb, `/api/v1/resolve?${q}&as_of=${T0 + DAY}`)).body.data;
    if (!(now.resolution === "tombstoned" && now.subject_id === M && now.tombstone?.reason === "merged" && now.tombstone.successor === K && validate(def("resolution"), now).length === 0)) bad.push([q, now]);
    if (!/^resolved/.test(then.resolution) || then.tombstone !== null) early.push([q, then]);
  }
  check("resolve: ticker, name, provider id, chain with address, and address alone all answer that the asset was merged, and into what", bad.length === 0, bad);
  check("resolve: a date before the merge still answers the asset itself", early.length === 0, early);
}

/* ---------- resolve by name, and by address without a chain (#157) ---------- */
{
  const { db, A1, E } = await seeded();
  const mk = async (kind, tag, names = []) => {
    const id = await mintRegistryId(db, kind);
    if (kind === "asset") await applyEvent(db, { eventKey: `rn:${tag}`, op: "create-asset", reason: "fixture", args: { id, effectiveAt: T0 }, prov: prov(T0, tag) });
    for (const [k, v] of names) await addName(db, { subjectId: id, nameKind: k, value: v, validFrom: T0 }, prov(T0, `${tag}-${k}`), { reason: "name", eventKey: `rn:${tag}:${k}` });
    return id;
  };
  const P = await mk("protocol", "p", [["display_name", "Fixture Lending"]]);
  const X = await mk("asset", "x", [["display_name", "Shared Name"]]), Y = await mk("asset", "y", [["display_name", "Shared Name"]]);
  const r = async (q) => { const x = await get(db, `/api/v1/resolve?${q}`); return { ...x, d: x.body.data }; };
  const ent = await r("name=fixture%20issuer%20ltd");
  check("name: an issuer is found by its legal name, any case, with a link to its record", ent.d.resolution === "resolved" && ent.d.subject_id === E && ent.d.candidates[0].canonical_path === `/api/v1/entities/${E}`
    && validate(def("resolution"), ent.d).length === 0, [ent.d, validate(def("resolution"), ent.d)]);
  const pr = await r("name=Fixture%20Lending");
  check("name: a protocol is found; it has no by-id read, so no link is given", pr.d.subject_id === P && pr.d.candidates[0].canonical_path === null, pr.d);
  const both = await r("name=Shared%20Name");
  check("name: two subjects with one name are ambiguous, never one guess", both.d.resolution === "ambiguous" && both.d.subject_id === null && both.d.candidates.map((c) => c.id).sort().join() === [X, Y].sort().join(), both.d);
  check("name: part of a name, or a wildcard, is not a match", (await r("name=Shared")).d.resolution === "not-found" && (await r("name=Shared%25")).d.resolution === "not-found");
  check("name: not found before it was recorded", (await r(`name=Fixture%20Lending&known_at=${T0}`)).d.resolution === "not-found");

  const addr = "0x" + "1a".repeat(20), dep = async (assetId, chain, tag, o = {}) => applyEvent(db, { eventKey: `rn:${tag}`, op: "add-deployment", reason: "fixture",
    args: { effectiveAt: T0, deployment: { id: await mintRegistryId(db, "deployment"), assetId, chainNamespace: "eip155", chainReference: chain, assetNamespace: "erc20", assetReference: addr, tokenStandard: "erc20", decimals: 18, finalized: true, firstSeenRef: "fixture:1", ...o } }, prov: prov(T0, tag) });
  const d1 = await dep(A1, "990011", "d1"), d2 = await dep(A1, "990012", "d2");
  check("(fixture) deployments recorded", d1.status === "applied" && d2.status === "applied", [d1, d2]);
  const one = await r(`address=${addr.toUpperCase().replace("0X", "0x")}`);
  check("address only: one asset on two chains resolves to it, each chain named", one.d.by === "address" && one.d.subject_id === A1 && one.d.candidates.length === 1
    && one.d.candidates[0].matches.map((m) => m.chain).join() === "eip155:990011,eip155:990012" && validate(def("resolution"), one.d).length === 0, one.d);
  await dep(X, "990013", "d3");
  const amb = await r(`address=${addr}`);
  check("address only: another asset at that address on a third chain makes it ambiguous", amb.d.resolution === "ambiguous" && amb.d.subject_id === null && amb.d.candidates.length === 2, amb.d);
  check("…and the chain settles it", (await r(`chain=eip155:990013&address=${addr}`)).d.subject_id === X);
  await dep(Y, "990014", "d4", { finalized: false });
  check("address only: a provisional deployment is never listed", !(await r(`address=${addr}`)).d.candidates.some((c) => c.id === Y));
  check("address only: unknown → not-found; malformed, and the native slip44 form → 400", (await r(`address=0x${"2b".repeat(20)}`)).d.resolution === "not-found"
    && (await r("address=0x12")).status === 400 && (await r("address=60&standard=slip44")).status === 400);
  check("address only: a standard named after an object's own machinery is a bad request, not an outage",
    (await Promise.all(["__proto__", "constructor"].map((x) => r(`address=${addr}&standard=${x}`)))).every((x) => x.status === 400));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} read-api-v1 checks passed`);
process.exit(failed.length ? 1 : 0);
