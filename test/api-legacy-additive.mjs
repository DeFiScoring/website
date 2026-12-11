/* #180 additive fields on the frozen legacy payloads: added keys only, values from the #174
 * inventory, golden shapes still pass, no asset-severity value. Standalone: `node test/api-legacy-additive.mjs`.
 * The router is not changed here (worker/index.js is coordinated on #200); this exercises the
 * pure additive functions on real legacy responses produced by the unchanged worker.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { LEGACY_INVENTORY } from "../worker/lib/quantity.js";
import { ADDITIVE_KEYS, LEGACY_PROTOCOL_MODEL, walletAdditive, protocolAdditive } from "../worker/lib/legacy-additive.js";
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

installStubs();
const env = { HEALTH_DB: new D1(path.join(root, "migrations")), DEFI_CACHE: new KV(), ETHERSCAN_API_KEY: "stub", ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" };
const golden = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/legacy-api-shapes.json"), "utf8")).cases;
async function get(target, i) {
  const res = await worker.fetch(new Request(ORIGIN + target, { headers: { "CF-Connecting-IP": `198.51.100.${i}` } }), env, { waitUntil() {} });
  return { status: res.status, body: await res.json() };
}
const cases = [
  { id: "wallet_scored", target: `/api/wallet-score?address=${WALLET}`, add: (b) => walletAdditive(b, { address: WALLET }) },
  { id: "wallet_unscored", target: `/api/wallet-score?wallet=${EMPTY_WALLET}`, add: (b) => walletAdditive(b, { address: EMPTY_WALLET }) },
  { id: "protocol_scored", target: "/api/score/aave-v3", add: (b) => protocolAdditive(b, { slug: "aave-v3" }) },
];
const walletInv = LEGACY_INVENTORY.find((e) => e.id === "wallet_score");
const protoInv = LEGACY_INVENTORY.find((e) => e.id === "protocol_safety_score");
let i = 1;
for (const c of cases) {
  const { status, body } = await get(c.target, i++);
  check(`${c.id}: live legacy response still matches its golden status`, status === golden[c.id].status, { status });
  const before = structuredClone(body);
  const after = c.add(body);
  check(`${c.id}: input body is not mutated`, JSON.stringify(body) === JSON.stringify(before));
  check(`${c.id}: every legacy key keeps its exact value`, Object.keys(before).every((k) => JSON.stringify(after[k]) === JSON.stringify(before[k])));
  check(`${c.id}: golden shape passes with the additions (additive only)`, regressions(golden[c.id].shape, shape(after)).length === 0, regressions(golden[c.id].shape, shape(after)));
  const added = Object.keys(after).filter((k) => !(k in before));
  check(`${c.id}: only the documented additive keys are added`, added.every((k) => ADDITIVE_KEYS.includes(k)), added);
  check(`${c.id}: scale carries min, max, direction and bands_ref`, ["min", "max", "direction", "bands_ref"].every((k) => after.scale[k] !== undefined));
  if (c.id.startsWith("wallet")) {
    check(`${c.id}: wallet scale is 300–850, higher is more creditworthy, from the #174 inventory`,
      after.scale.min === 300 && after.scale.max === 850 && after.scale.direction === walletInv.direction && after.quantity === walletInv.quantity && after.subject.type === "wallet");
    check(`${c.id}: no model descriptor is added to the wallet payload (it already has model)`, !("model" in after) || JSON.stringify(after.model) === JSON.stringify(before.model));
  } else {
    check("protocol: scale is 0–100, higher is safer, from the #174 inventory", after.scale.min === 0 && after.scale.max === 100 && after.scale.direction === protoInv.direction && after.scale.direction === "higher_is_safer");
    check("protocol: carries the registered legacy model and no successor", JSON.stringify(after.model) === JSON.stringify({ family_id: "protocol-safety", version: "legacy-2026", superseded_by: null }));
  }
  const keys = [];
  (function walk(o) { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { keys.push(k); walk(v); } })(after);
  check(`${c.id}: no asset-severity value, band or conversion appears`, !keys.some((k) => /severity|risk_band|converted|asset_risk/i.test(k)) && after.scale.direction !== "higher_is_more_risk");
}
// refusal to overwrite
let refused = null;
try { walletAdditive({ score: 700, scale: "x" }, { address: WALLET }); } catch (e) { refused = e; }
check("a body that already has an additive key is refused, never overwritten", refused && /refusing to overwrite/.test(refused.message));
let typeErr = null;
try { protocolAdditive(null, { slug: "x" }); } catch (e) { typeErr = e; }
check("a non-object body is refused", typeErr instanceof TypeError);
check("a successor model is reported as superseded_by, the legacy output kept",
  protocolAdditive({ score: 70, band: "green" }, { slug: "x", model: { ...LEGACY_PROTOCOL_MODEL, superseded_by: "protocol-risk@1.0.0" } }).model.superseded_by === "protocol-risk@1.0.0");
check("bands_ref anchors exist in the migration notes", ["wallet-credit-score-get-apiwallet-score", "protocol-safety-score-get-apiscoreslug"].every((a) => {
  const md = fs.readFileSync(path.join(root, "docs/api-migration.md"), "utf8");
  return md.split("\n").filter((l) => l.startsWith("### ")).map((l) => l.slice(4).toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-")).includes(a);
}));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
