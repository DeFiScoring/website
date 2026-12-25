/* #180 additive fields on the frozen legacy payloads: added keys only, values from the #174
 * inventory, golden shapes still pass, no asset-severity value. Standalone: `node test/api-legacy-additive.mjs`.
 * The responses come from the real router (worker/index.js) with stubbed providers.
 *
 * `subject` is not one of the added keys. The wallet response already carries it over HTTP as
 * `{ subject_type, subject_id }` (#156); the adapter must leave it exactly as served, and must
 * never produce a `{ type, id }` subject on either payload (#562).
 *
 * `quantity` and `scale` on the wallet payload, `scale` and `model` on the protocol payload are
 * served (#180): every value assertion runs on
 * the HTTP response. The served body minus those keys is the legacy body, and the adapter applied
 * to it must rebuild the served body exactly, so nothing else can have been added or changed.
 *
 * A throw inside a case is that case's FAIL line; the other cases and the summary still run.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { LEGACY_INVENTORY } from "../worker/lib/quantity.js";
import { ADDITIVE_KEYS, LEGACY_PROTOCOL_MODEL, walletAdditive, protocolAdditive, serveLegacyProtocol } from "../worker/lib/legacy-additive.js";
import { parseSubject } from "../worker/lib/subject.js";
import { createOverride, revokeOverride, currentCondition } from "../worker/lib/overrides.js";
import { planSeed, applySeed } from "../worker/lib/registry-seed.js";
import { installStubs, EMPTY_WALLET } from "./fixtures/legacy-api-stubs.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "https://defiscoring.com";
const WALLET = "0x71c7656ec7ab88b098defb751b7401b5f6d8976f";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const jsonType = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
function shape(v) {
  const t = jsonType(v);
  if (t === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])]));
  if (t === "array") return v.length ? [shape(v[0])] : [];
  return t;
}
function regressions(gold, real, at = "") {
  if (typeof gold === "string") return gold !== "null" && real !== "null" && gold !== real ? [`${at}: was ${gold}`] : [];
  if (Array.isArray(gold)) return !Array.isArray(real) ? (real !== "null" ? [`${at}: was array`] : []) : gold.length && real.length ? regressions(gold[0], real[0], `${at}[0]`) : [];
  if (typeof real !== "object" || Array.isArray(real)) return real !== "null" ? [`${at}: was object`] : [];
  return Object.keys(gold).flatMap((k) => (!(k in real) ? [`missing ${at ? at + "." : ""}${k}`] : regressions(gold[k], real[k], at ? `${at}.${k}` : k)));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Paths of every `null` in a body, e.g. `score`, `pillars.loan_reliability.lowestHealthFactor`. */
function nullPaths(v, at = "") {
  if (v === null) return [at];
  if (!v || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, x]) => nullPaths(x, at ? `${at}.${k}` : k));
}
const valueAt = (v, p) => p.split(".").reduce((o, k) => (o == null ? undefined : o[k]), v);
/** A subject in the shape the adapter used to build. */
const oldShape = (s) => !!s && typeof s === "object" && ("type" in s || "id" in s);
/** A case that throws records one FAIL and lets the rest run. */
async function attempt(name, fn) {
  try { await fn(); } catch (e) { check(`${name}: ran without an exception`, false, `threw: ${e.message}`); }
}
/** Returns the error an adapter call throws, or null. */
function thrown(fn) { try { fn(); return null; } catch (e) { return e; } }

installStubs();
const env = { HEALTH_DB: new D1(path.join(root, "migrations")), DEFI_CACHE: new KV(), ETHERSCAN_API_KEY: "stub", ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" };
const golden = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/legacy-api-shapes.json"), "utf8")).cases;
async function get(target, i) {
  const res = await worker.fetch(new Request(ORIGIN + target, { headers: { "CF-Connecting-IP": `198.51.100.${i}` } }), env, { waitUntil() {} });
  return { status: res.status, body: await res.json() };
}
const cases = [
  { id: "wallet_scored", kind: "wallet", address: WALLET, target: `/api/wallet-score?address=${WALLET}`, add: (b) => walletAdditive(b) },
  // Asked for in upper-case hex: the served subject_id is the lower-case address all the same.
  { id: "wallet_unscored", kind: "wallet", address: EMPTY_WALLET, target: `/api/wallet-score?wallet=0x${EMPTY_WALLET.slice(2).toUpperCase()}`, add: (b) => walletAdditive(b) },
  { id: "protocol_scored", kind: "protocol", target: "/api/score/aave-v3", add: (b) => protocolAdditive(b) },
];
const walletInv = LEGACY_INVENTORY.find((e) => e.id === "wallet_score");
const protoInv = LEGACY_INVENTORY.find((e) => e.id === "protocol_safety_score");
let i = 1;
for (const c of cases) await attempt(c.id, async () => {
  const { status, body: served } = await get(c.target, i++);
  check(`${c.id}: live legacy response still matches its golden status`, status === golden[c.id].status, { status });
  // The served body minus the documented additive keys is the legacy body. Re-applying the adapter
  // to it must give back exactly the served body: nothing else was added, removed or changed.
  const extra = ADDITIVE_KEYS[c.kind];
  const before = Object.fromEntries(Object.entries(served).filter(([k]) => !extra.includes(k)));
  const after = served;
  check(`${c.id}: the HTTP response carries every additive key (${extra.join(", ")})`, extra.every((k) => k in served), extra.filter((k) => !(k in served)));
  let rebuilt = null;
  const refusal = thrown(() => { rebuilt = c.add(before); });
  check(`${c.id}: the served body is the legacy body plus the adapter's output, nothing else`, !refusal && same(rebuilt, served),
    refusal ? `threw: ${refusal.message}` : Object.keys(served).filter((k) => !same(served[k], rebuilt?.[k])));
  check(`${c.id}: the served body again through the adapter is refused, never overwritten`,
    thrown(() => c.add(structuredClone(served)))?.message === `refusing to overwrite legacy keys: ${extra.join(", ")}`);
  const nulls = nullPaths(before);
  check(`${c.id}: every null in the legacy body is still null when served (${nulls.length})`, nulls.every((p) => valueAt(after, p) === null), nulls.filter((p) => valueAt(after, p) !== null));
  check(`${c.id}: golden shape passes with the additions (additive only)`, regressions(golden[c.id].shape, shape(after)).length === 0, regressions(golden[c.id].shape, shape(after)));
  check(`${c.id}: the additive keys are not golden legacy keys`, extra.every((k) => !(k in golden[c.id].shape)));
  check(`${c.id}: scale carries min, max, direction and bands_ref`, ["min", "max", "direction", "bands_ref"].every((k) => after.scale?.[k] !== undefined), after.scale);
  check(`${c.id}: no subject in the old { type, id } shape`, !oldShape(after.subject), after.subject);
  if (c.kind === "wallet") {
    check(`${c.id}: wallet scale is 300–850, higher is more creditworthy, from the #174 inventory`,
      after.scale.min === 300 && after.scale.max === 850 && after.scale.direction === walletInv.direction && after.quantity === walletInv.quantity);
    const expected = { subject_type: "wallet", subject_id: c.address };
    check(`${c.id}: the served response carries subject { subject_type: "wallet", subject_id: <lower-case address> } (#156)`,
      same(after.subject, expected) && /^0x[0-9a-f]{40}$/.test(after.subject.subject_id) && parseSubject(after.subject).status === "valid", after.subject);
    check(`${c.id}: the wallet payload keeps its own model (a version string); no descriptor replaces it`, typeof after.model === "string", after.model);
  } else {
    check("protocol: scale is 0–100, higher is safer, from the #174 inventory; no quantity (its inventoried name is risk_severity)", after.scale.min === 0 && after.scale.max === 100 && after.scale.direction === protoInv.direction && after.scale.direction === "higher_is_safer" && !("quantity" in after));
    check("protocol: carries the registered legacy model and no successor", same(after.model, { family_id: "protocol-safety", version: "legacy-2026", superseded_by: null }));
    check("protocol: no subject until a slug maps to a registry id (#159); one that is present validates",
      !("subject" in after) || parseSubject(after.subject).status === "valid", after.subject);
  }
  if (c.id === "wallet_unscored") {
    check("wallet_unscored: the unscored response has null values to keep (score among them), and still states its scale", before.scored === false && nulls.includes("score") && after.score === null && after.scale?.direction === walletInv.direction, nulls);
  }
  const keys = [];
  (function walk(o) { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { keys.push(k); walk(v); } })(after);
  check(`${c.id}: no asset-severity value, band or conversion appears`, !keys.some((k) => /severity|risk_band|converted|asset_risk/i.test(k)) && after.scale.direction !== "higher_is_more_risk");
});

// Protocol paths other than a fresh score: the cache replay, the stored copies, the non-score answers.
await attempt("protocol cache replay", async () => {
  const first = await get("/api/score/aave-v3", 40);
  const replay = await get("/api/score/aave-v3", 41);
  check("protocol cache replay: served with the additive keys exactly once, same values as the fresh answer",
    replay.status === 200 && replay.body.cached === true && same(replay.body.scale, first.body.scale) && same(replay.body.model, first.body.model) && !("quantity" in replay.body),
    { status: replay.status, cached: replay.body.cached, scale: replay.body.scale });
  const raw = [...env.DEFI_CACHE.m.entries()];
  const protoCopies = raw.filter(([k]) => /aave-v3/.test(k));
  check("protocol stored copies (score cache, last-good) hold the handler's payload, without the additive keys",
    protoCopies.length > 0 && protoCopies.every(([, v]) => { const o = JSON.parse(v); return !("quantity" in o) && !("scale" in o) && !("model" in o); }),
    protoCopies.map(([k, v]) => [k, Object.keys(JSON.parse(v))]));
});
await attempt("protocol non-score answers", async () => {
  const bad = await get("/api/score/" + encodeURIComponent("not a slug!"), 42);
  check("an invalid slug (400 error body) gains no additive keys", bad.status === 400 && !("scale" in bad.body) && !("model" in bad.body), bad);
});
await attempt("protocol unavailable", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => (String(u).includes("api.llama.fi") ? new Response("upstream down", { status: 503 }) : realFetch(u, init));
  try {
    const res = await get("/api/score/compound-v3", 43);
    check("protocol unavailable (no last-good): status and null score kept, scale and model still stated",
      res.status === 502 && res.body.status === "unavailable" && res.body.score === null && res.body.scale?.direction === "higher_is_safer" && res.body.model?.version === "legacy-2026",
      { status: res.status, body: res.body });
  } finally { globalThis.fetch = realFetch; }
});

// refusal to overwrite: each key an adapter adds, already present, stops it; the body is left as it was
const REFUSALS = [
  ...["quantity", "scale"].map((k) => ["wallet", k, (b) => walletAdditive(b)]),
  ...["scale", "model"].map((k) => ["protocol", k, (b) => protocolAdditive(b)]),
];
check("the additive keys are quantity and scale on the wallet payload, scale and model on the protocol payload; subject is not one of them",
  same(ADDITIVE_KEYS, { wallet: ["quantity", "scale"], protocol: ["scale", "model"] }), ADDITIVE_KEYS);
for (const [kind, key, add] of REFUSALS) await attempt(`refusal ${kind}.${key}`, async () => {
  const body = { score: 70, [key]: "already here" };
  const before = structuredClone(body);
  let out;
  const e = thrown(() => { out = add(body); });
  check(`a ${kind} body that already has \`${key}\` is refused, never overwritten`,
    e instanceof Error && e.message === `refusing to overwrite legacy keys: ${key}` && out === undefined && same(body, before), { threw: e?.message, out });
});
await attempt("refusal names every clash", async () => {
  const e = thrown(() => protocolAdditive({ score: 70, quantity: "q", scale: "s", model: "m" }));
  check("a refusal names every key that is already present", e?.message === "refusing to overwrite legacy keys: scale, model", e?.message);
});
await attempt("subject passes through", async () => {
  const served = { subject_type: "wallet", subject_id: WALLET };
  const out = walletAdditive({ score: 700, model: "2026.11", subject: served });
  check("a wallet body's own subject and model are not additive keys: kept, not refused", same(out.subject, served) && out.model === "2026.11" && !oldShape(out.subject), out);
  const bare = [walletAdditive({ score: 700 }), protocolAdditive({ score: 70, band: "green" })];
  check("neither adapter adds a subject to a body that has none", bare.every((o) => !("subject" in o)), bare.map((o) => Object.keys(o)));
});
// The protocol subject (#156): serveLegacyProtocol states it for a slug with a current registry mapping.
await attempt("protocol subject", async () => {
  const db = new D1(path.join(root, "migrations"));
  await applySeed(db, planSeed({ protocols: [{ slug: "synthetic-lend", name: "Synthetic Lend", category: "Lending", contracts: [] }] }), { at: 1767225600000, sourceCommit: "fixture" });
  let reads = 0;
  const counted = { prepare: (sql) => { reads++; return db.prepare(sql); } };
  const legacy = (over = {}, status = 200) => new Response(JSON.stringify({ success: true, slug: "synthetic-lend", status: "observed", score: 70, ...over }), { status, headers: { "content-type": "application/json", "x-kept": "1" } });
  const serve = async (res, opts) => { const r = await serveLegacyProtocol(res, opts); return { status: r.status, headers: r.headers, body: await r.json() }; };

  const mapped = await serve(legacy(), { slug: "synthetic-lend", db: counted, conditionFor: currentCondition });
  const { subject, critical_condition: _condition, ...rest } = mapped.body;
  const parsed = parseSubject(subject);
  check("protocol subject: a mapped slug → { subject_type: \"protocol\", subject_id: \"prt_…\" }, with two reads (mapping, overrides in force)",
    parsed.status === "valid" && subject.subject_type === "protocol" && /^prt_/.test(subject.subject_id) && !oldShape(subject) && reads === 2, { subject, reads });
  const without = await serve(legacy());
  check("protocol subject: everything else in the answer is as without it, status and headers included",
    same(rest, without.body) && !("subject" in without.body) && mapped.status === 200 && mapped.headers.get("x-kept") === "1", rest);
  check("protocol subject: the slug is matched in any case, as the route accepts it", same((await serve(legacy(), { slug: "Synthetic-Lend", db })).body.subject, subject));
  const down = await serve(legacy({ status: "unavailable", score: null }, 502), { slug: "synthetic-lend", db });
  check("protocol subject: an unavailable answer keeps its 502 and null score, and states its subject", down.status === 502 && down.body.score === null && same(down.body.subject, subject), down.body);

  const broken = { prepare() { throw new Error("D1 down"); } };
  const none = [
    await serve(legacy(), { slug: "not-mapped", db }), await serve(legacy(), { slug: "synthetic-lend", db: null }),
    await serve(legacy(), { slug: "synthetic-lend", db: broken }), await serve(legacy(), { db }), await serve(legacy(), { slug: "bad slug!", db }),
  ];
  check("protocol subject: no mapping, no database, a failed read, no slug or a bad slug → the same answer without a subject",
    none.every((r) => r.status === 200 && same(r.body, without.body)), none.map((r) => r.body));
  reads = 0;
  const err = new Response(JSON.stringify({ success: false, error: "Protocol not found on DeFiLlama" }), { status: 404 });
  check("protocol subject: an answer that is not score-shaped is returned as it is, with no read", (await serveLegacyProtocol(err, { slug: "synthetic-lend", db: counted })) === err && reads === 0, reads);
  let threw = null;
  try { await serveLegacyProtocol(legacy({ subject: { type: "x" } }), { slug: "synthetic-lend", db }); } catch (e) { threw = e; }
  check("protocol subject: a body that already has a subject is refused, never overwritten", threw?.message === "refusing to overwrite legacy keys: subject", threw?.message);

  await db.prepare("UPDATE registry_identifier_mappings SET state = 'closed', valid_to = valid_from + 1, closed_at = recorded_at + 1 WHERE provider_id = 'synthetic-lend' AND state = 'current'").run();
  check("protocol subject: a closed mapping gives no subject", !("subject" in (await serve(legacy(), { slug: "synthetic-lend", db })).body));
});
// #525: a critical condition on a reviewed override in force for the protocol, beside the unchanged number.
await attempt("protocol critical condition", async () => {
  const seed = async (db, slug) => applySeed(db, planSeed({ protocols: [{ slug, name: "Synthetic", category: "Lending", contracts: [] }] }), { at: 1767225600000, sourceCommit: "fixture" });
  const db = new D1(path.join(root, "migrations"));
  await seed(db, "synthetic-lend");
  const T = (h) => new Date(Date.UTC(2026, 11, 1, h)).toISOString();
  const legacy = (over = {}, status = 200) => new Response(JSON.stringify({ success: true, slug: "synthetic-lend", status: "observed", score: 70, band: "green", ...over }), { status, headers: { "content-type": "application/json" } });
  const serve = async (now, over, status, d = db) => (await serveLegacyProtocol(legacy(over, status), { slug: "synthetic-lend", db: d, now, conditionFor: currentCondition })).json();
  const none = await serve(T(1));
  check("#525 protocol: none recorded reads 'no critical condition recorded as of <date>', never none or safe",
    same(none.critical_condition, { state: "none_recorded", codes: [], as_of: T(1), text: "no critical condition recorded as of 2026-12-01" }), none.critical_condition);
  const o = await createOverride(db, { ...none.subject, kind: "withhold", reason_code: "material_incident", reason_text: "Synthetic incident.", evidence_refs: ["evidence:synthetic"], actor_role: "risk_reviewer", approval_ref: "review-log#synthetic",
    starts_at: T(2), expires_at: T(10), review_by: T(6), condition_code: "confirmed_exploit", condition_evidence_type: "chain_state", condition_evidence_ref: "evidence:synthetic" }, { max_seconds: 86400, at: T(2), evidence: async () => [] });
  const at = {}; for (const h of [1, 2, 6, 7, 9, 10]) at[h] = await serve(T(h));
  const st = (h) => at[h].critical_condition.state;
  check("#525 protocol: the recorded condition is one added key; score, band and every other key are unchanged",
    same(at[2].critical_condition.codes, ["confirmed_exploit"]) && same({ ...at[2], critical_condition: 0 }, { ...none, critical_condition: 0 }), at[2]);
  check("#525 protocol: exact boundaries: active from its start, review_overdue after review-by, gone at expiry",
    st(1) === "none_recorded" && st(2) === "active" && st(6) === "active" && st(7) === "review_overdue" && st(9) === "review_overdue" && st(10) === "none_recorded", [1, 2, 6, 7, 9, 10].map(st));
  const down = await serve(T(3), { status: "unavailable", score: null }, 502);
  check("#525 protocol: an unavailable answer keeps its null score and still names the condition", down.score === null && same(down.critical_condition.codes, ["confirmed_exploit"]), down);
  const noOverrides = { prepare: (sql) => { if (/risk_overrides/.test(sql)) throw new Error("no such table: risk_overrides"); return db.prepare(sql); } };
  const unread = await serve(T(3), {}, 200, noOverrides);
  check("#525 protocol: overrides that cannot be read leave the field out, never 'none recorded'", !("critical_condition" in unread) && same(unread.subject, none.subject) && unread.score === 70, unread);
  await revokeOverride(db, o.override_id, { actor_role: "risk_reviewer", reason: "synthetic", at: T(4) });
  check("#525 protocol: a revoked condition stops at the revocation, not before", (await serve(T(3))).critical_condition.state === "active" && (await serve(T(4))).critical_condition.state === "none_recorded");

  // Through the real router: an unmapped slug is unchanged; once mapped the served answer gains the two keys and nothing else moves.
  const before = (await get("/api/score/aave-v3", 60)).body;
  await seed(env.HEALTH_DB, "aave-v3");
  const after = (await get("/api/score/aave-v3", 61)).body;
  const { subject, critical_condition, ...rest } = after;
  check("#525 route: GET /api/score/{slug} states the subject and condition only once the slug is mapped; nothing else changes",
    !("subject" in before) && !("critical_condition" in before) && /^prt_/.test(subject?.subject_id || "") && critical_condition?.state === "none_recorded" && same(rest, before), { before: Object.keys(before), after: Object.keys(after) });
  check("#525 route: the stored copies hold neither key", [...env.DEFI_CACHE.m.entries()].filter(([k]) => /aave-v3/.test(k)).every(([, v]) => !/critical_condition|"subject"/.test(v)));
  check("#156 route: an upper-case slug states the same subject", same((await get("/api/score/AAVE-V3", 62)).body.subject, subject));
  check("#156 route: an unknown protocol (404) and an invalid slug (400) state no subject",
    !("subject" in (await get("/api/score/not-a-protocol", 63)).body) && !("subject" in (await get("/api/score/aave_v3", 64)).body));
});
await attempt("non-object body", async () => {
  check("a non-object body is refused", [null, undefined, "x", []].every((b) => thrown(() => protocolAdditive(b)) instanceof TypeError && thrown(() => walletAdditive(b)) instanceof TypeError));
});
await attempt("successor model", async () => {
  check("a successor model is reported as superseded_by, the legacy output kept",
    protocolAdditive({ score: 70, band: "green" }, { model: { ...LEGACY_PROTOCOL_MODEL, superseded_by: "protocol-risk@1.0.0" } }).model.superseded_by === "protocol-risk@1.0.0");
});
await attempt("bands_ref anchors", async () => {
  const md = fs.readFileSync(path.join(root, "docs/api-migration.md"), "utf8");
  const anchors = md.split("\n").filter((l) => l.startsWith("### ")).map((l) => l.slice(4).toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-"));
  const refs = [walletAdditive({}).scale.bands_ref, protocolAdditive({}).scale.bands_ref];
  check("bands_ref anchors exist in the migration notes", refs.every((r) => r.startsWith("docs/api-migration.md#") && anchors.includes(r.split("#")[1])), refs);
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
