/* #180 additive fields on the frozen legacy payloads: added keys only, values from the #174
 * inventory, golden shapes still pass, no asset-severity value. Standalone: `node test/api-legacy-additive.mjs`.
 * The router is not changed here (worker/index.js is coordinated on #200); this exercises the
 * pure additive functions on real legacy responses produced by the unchanged worker.
 *
 * `subject` is not one of the added keys. The wallet response already carries it over HTTP as
 * `{ subject_type, subject_id }` (#156); the adapter must leave it exactly as served, and must
 * never produce a `{ type, id }` subject on either payload (#562).
 *
 * `quantity`, `scale` and the protocol `model` are not served yet, so they are checked on the
 * functions' output. Once the router serves them the adapter refuses the live body (the keys
 * are already there) and the "accepts the live legacy response" checks fail: that is the cue to
 * run the same value assertions on the HTTP response instead.
 *
 * A throw inside a case is that case's FAIL line; the other cases and the summary still run.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { LEGACY_INVENTORY } from "../worker/lib/quantity.js";
import { ADDITIVE_KEYS, LEGACY_PROTOCOL_MODEL, walletAdditive, protocolAdditive } from "../worker/lib/legacy-additive.js";
import { parseSubject } from "../worker/lib/subject.js";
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
  const { status, body } = await get(c.target, i++);
  check(`${c.id}: live legacy response still matches its golden status`, status === golden[c.id].status, { status });
  const before = structuredClone(body);
  let after = null;
  const refusal = thrown(() => { after = c.add(body); });
  check(`${c.id}: the adapter accepts the live legacy response`, !refusal, `threw: ${refusal?.message}`);
  if (refusal) return;
  check(`${c.id}: input body is not mutated`, same(body, before));
  check(`${c.id}: every legacy key keeps its exact value`, Object.keys(before).every((k) => k in after && same(after[k], before[k])),
    Object.keys(before).filter((k) => !(k in after && same(after[k], before[k]))));
  const nulls = nullPaths(before);
  check(`${c.id}: every null in the legacy response is still null (${nulls.length})`, nulls.every((p) => valueAt(after, p) === null), nulls.filter((p) => valueAt(after, p) !== null));
  check(`${c.id}: golden shape passes with the additions (additive only)`, regressions(golden[c.id].shape, shape(after)).length === 0, regressions(golden[c.id].shape, shape(after)));
  const added = Object.keys(after).filter((k) => !(k in before));
  check(`${c.id}: exactly the documented additive keys are added (${ADDITIVE_KEYS[c.kind].join(", ")})`, same([...added].sort(), [...ADDITIVE_KEYS[c.kind]].sort()), added);
  check(`${c.id}: scale carries min, max, direction and bands_ref`, ["min", "max", "direction", "bands_ref"].every((k) => after.scale[k] !== undefined));
  check(`${c.id}: no subject in the old { type, id } shape`, !oldShape(after.subject), after.subject);
  if (c.kind === "wallet") {
    check(`${c.id}: wallet scale is 300–850, higher is more creditworthy, from the #174 inventory`,
      after.scale.min === 300 && after.scale.max === 850 && after.scale.direction === walletInv.direction && after.quantity === walletInv.quantity);
    const expected = { subject_type: "wallet", subject_id: c.address };
    check(`${c.id}: the served response carries subject { subject_type: "wallet", subject_id: <lower-case address> } (#156)`,
      same(before.subject, expected) && /^0x[0-9a-f]{40}$/.test(before.subject.subject_id) && parseSubject(before.subject).status === "valid", before.subject);
    check(`${c.id}: subject after the adapter is the served subject, unchanged`, same(after.subject, before.subject) && same(after.subject, expected), after.subject);
    check(`${c.id}: no model descriptor is added to the wallet payload (it already has model)`, "model" in before && same(after.model, before.model));
  } else {
    check("protocol: scale is 0–100, higher is safer, from the #174 inventory", after.scale.min === 0 && after.scale.max === 100 && after.scale.direction === protoInv.direction && after.scale.direction === "higher_is_safer");
    check("protocol: carries the registered legacy model and no successor", same(after.model, { family_id: "protocol-safety", version: "legacy-2026", superseded_by: null }));
    check("protocol: no subject until a slug maps to a registry id (#159); one that is present validates",
      !("subject" in after) || parseSubject(after.subject).status === "valid", after.subject);
  }
  if (c.id === "wallet_unscored") {
    check("wallet_unscored: the unscored response has null values to keep (score among them)", before.scored === false && nulls.includes("score") && after.score === null, nulls);
  }
  const keys = [];
  (function walk(o) { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { keys.push(k); walk(v); } })(after);
  check(`${c.id}: no asset-severity value, band or conversion appears`, !keys.some((k) => /severity|risk_band|converted|asset_risk/i.test(k)) && after.scale.direction !== "higher_is_more_risk");
});

// refusal to overwrite: each key an adapter adds, already present, stops it; the body is left as it was
const REFUSALS = [
  ...["quantity", "scale"].map((k) => ["wallet", k, (b) => walletAdditive(b)]),
  ...["quantity", "scale", "model"].map((k) => ["protocol", k, (b) => protocolAdditive(b)]),
];
check("the additive keys are quantity and scale, plus model on the protocol payload; subject is not one of them",
  same(ADDITIVE_KEYS, { wallet: ["quantity", "scale"], protocol: ["quantity", "scale", "model"] }), ADDITIVE_KEYS);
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
  check("a refusal names every key that is already present", e?.message === "refusing to overwrite legacy keys: quantity, scale, model", e?.message);
});
await attempt("subject passes through", async () => {
  const served = { subject_type: "wallet", subject_id: WALLET };
  const out = walletAdditive({ score: 700, model: "2026.11", subject: served });
  check("a wallet body's own subject and model are not additive keys: kept, not refused", same(out.subject, served) && out.model === "2026.11" && !oldShape(out.subject), out);
  const bare = [walletAdditive({ score: 700 }), protocolAdditive({ score: 70, band: "green" })];
  check("neither adapter adds a subject to a body that has none", bare.every((o) => !("subject" in o)), bare.map((o) => Object.keys(o)));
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
