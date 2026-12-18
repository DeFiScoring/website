#!/usr/bin/env node
// S21 (#176, #523, #524): one-registry reconciliation.
//
// LEGACY_MODELS and the class parameter documents are the only identity
// sources. This suite reads every other place a model is named (cards, the
// #523 browser inventory and its scale maps, the server remap) and fails on
// any disagreement. It adds no register. Findings that need an owner or
// research decision are printed as OPEN and pinned: they may only go down.
//
// Independent oracles: the registered 0–100 → 300–850 remap is recomputed
// with exact integer (BigInt) half-up rounding, without importing score.js,
// and compared with the float arithmetic both the server and the dashboard
// apply; the worker's 300–850 → 0–1 fraction is checked on every integer.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { CLASS_TRACKS } from "../worker/lib/class-gate.js";
import { fractionOf, SCORE_MIN, SCORE_MAX } from "../worker/lib/bands.js";
import {
  reconcile, cardIdentity, parseModelRef, scaleMapAllowed, serverRemapProblems, declaredFamilies, MODEL_INVENTORY_VERSION,
} from "../worker/lib/model-inventory.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
let pass = 0, total = 0;
function check(name, cond, detail) {
  total++;
  if (cond) pass++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const clone = (x) => JSON.parse(JSON.stringify(x));

// ── load the real sources ──────────────────────────────────────────────────
const cardPaths = [
  ...fs.readdirSync(path.join(root, "docs/models/cards")).filter((n) => n.endsWith(".md") && n !== "_template.md").map((n) => `docs/models/cards/${n}`),
  ...fs.readdirSync(path.join(root, "docs/models/cards/legacy")).filter((n) => n.endsWith(".md")).map((n) => `docs/models/cards/legacy/${n}`),
].sort();
const cards = cardPaths.map((p) => ({ path: p, md: read(p) }));
const classParams = fs.readdirSync(path.join(root, "docs/models/classes")).sort()
  .filter((d) => fs.existsSync(path.join(root, `docs/models/classes/${d}/params.draft.json`)))
  .map((d) => ({ path: `docs/models/classes/${d}/params.draft.json`, doc: JSON.parse(read(`docs/models/classes/${d}/params.draft.json`)) }));
const matrices = [{ path: "docs/models/classes/network/matrix.json", doc: JSON.parse(read("docs/models/classes/network/matrix.json")) }];
const browser = JSON.parse(read("docs/data-contracts/browser-scorers.json"));
const sources = { "worker/lib/score.js": read("worker/lib/score.js") };
const base = { legacyModels: LEGACY_MODELS, classParams, matrices, classTracks: CLASS_TRACKS, cards, browser, sources };
const real = reconcile(base);

// ── the real sources agree ─────────────────────────────────────────────────
{
  check(`contract version is ${MODEL_INVENTORY_VERSION}`, MODEL_INVENTORY_VERSION === "1.0.0");
  check("every card under docs/models/cards (and legacy/) is read", cards.length >= 12, cards.length);
  check("reconciliation of the real sources: zero problems", real.problems.length === 0, real.problems);
  check("every card resolves to a declared family (no undeclared card)", real.open.card_family_undeclared.length === 0, real.open.card_family_undeclared);
  const fam = new Set(real.rows.map((r) => r.family_id));
  check("every LEGACY_MODELS family is in the reconciled rows", LEGACY_MODELS.every((m) => fam.has(m.family.family_id)));
  check("every class track with a parameter document is one family, declared once",
    classParams.every(({ doc }) => real.rows.filter((r) => r.family_id === doc.family_id).length === 1));
  const live = real.rows.filter((r) => r.state === "active");
  check("the live families are exactly the three legacy models", JSON.stringify(live.map((r) => r.family_id).sort()) ===
    JSON.stringify(["protocol-safety", "wallet-credit", "wallet-health-legacy"]), live.map((r) => r.family_id));
  check("every live family carries quantity, scale, direction and horizon",
    live.every((r) => r.quantity && r.scale && r.direction && r.horizon), live);
  check("no published family is a draft: drafts are only class parameter documents and the network matrix",
    real.rows.filter((r) => r.state === "draft").every((r) => r.source !== "LEGACY_MODELS"));
}

// ── R1–R7 refuse the failure each one names ────────────────────────────────
{
  const run = (patch) => reconcile({ ...base, ...patch }).problems;
  const has = (ps, prefix) => ps.some((p) => p.startsWith(prefix));

  const twice = declaredFamilies({ legacyModels: LEGACY_MODELS, classParams: [...classParams, { path: "x.json", doc: { family_id: "wallet-credit", version: "9" } }] });
  check("R1: a family declared by two sources is refused (one registry)", twice.problems.some((p) => p.startsWith("family_declared_twice:wallet-credit")), twice.problems);

  const badVer = cards.map((c) => c.path.endsWith("legacy/wallet-credit.md") ? { ...c, md: c.md.replace("wallet-credit@2026.11", "wallet-credit@2026.12") } : c);
  check("R1: a card naming another version than the registry fails", has(run({ cards: badVer }), "card_version_mismatch:docs/models/cards/legacy/wallet-credit.md"));
  const unknown = [...cards, { path: "docs/models/cards/ghost.md", md: "# Model card: ghost · ghost-risk@1.0.0\n" }];
  check("R1: a card for an undeclared family is counted open, not silently accepted",
    reconcile({ ...base, cards: unknown }).open.card_family_undeclared.some((s) => s.startsWith("docs/models/cards/ghost.md")));
  const noH1 = [...cards, { path: "docs/models/cards/bad.md", md: "# A card\n" }];
  check("R1: a card without a parseable identity line fails", has(run({ cards: noH1 }), "card_identity_unparsed:docs/models/cards/bad.md"));
  const wrongClass = cards.map((c) => c.path.endsWith("/rwa.md") ? { ...c, md: c.md.replace("# Model card: rwa ·", "# Model card: stablecoin ·") } : c);
  check("R1: a class card whose label is not its parameter document's class fails", has(run({ cards: wrongClass }), "card_class_mismatch:docs/models/cards/rwa.md"));

  const noCard = cards.filter((c) => !c.path.endsWith("legacy/protocol-safety.md"));
  check("R2: a live legacy family without its card fails", has(run({ cards: noCard }), "live_family_without_card:protocol-safety"));

  const badQ = cards.map((c) => c.path.endsWith("legacy/wallet-credit.md") ? { ...c, md: c.md.replace("Quantity: `wallet_creditworthiness`", "Quantity: `risk_severity`") } : c);
  check("R3: a legacy card stating another quantity fails", has(run({ cards: badQ }), "card_quantity_mismatch:docs/models/cards/legacy/wallet-credit.md"));
  const badS = cards.map((c) => c.path.endsWith("legacy/protocol-safety.md") ? { ...c, md: c.md.replace("0 to 100", "0 to 10") } : c);
  check("R3: a legacy card stating another scale fails", has(run({ cards: badS }), "card_scale_unstated:docs/models/cards/legacy/protocol-safety.md"));

  const b1 = clone(browser); b1.shared_tables["assets/js/score-bands.js"].model = "wallet-credt";
  check("R4: a browser table naming an unknown family fails", has(run({ browser: b1 }), "browser_model_unknown:assets/js/score-bands.js"));
  const b2 = clone(browser); b2.shared_tables["assets/js/rwa-grade-bands.js"].model = "rwa-asset-heuristic@browser-2025";
  check("R4: a browser table naming another version fails", has(run({ browser: b2 }), "browser_model_version_mismatch:assets/js/rwa-grade-bands.js"));
  const b3 = clone(browser); b3.scorers[0].model = "some heuristic";
  check("R4: a free-text model reference fails unless it says 'not in effect'", has(run({ browser: b3 }), "browser_model_unresolvable:"));

  const b4 = clone(browser); b4.scale_maps[0].maps = [{ from: [0, 100], to: [0, 1000] }];
  check("R5: a registered remap onto a scale the family does not declare fails", has(run({ browser: b4 }), "scale_map_target_scale_mismatch:assets/js/dashboard-score.js#drawLedger"));
  const b5 = clone(browser); b5.scale_maps[0].model = "protocol-safety@legacy-2026"; b5.scale_maps[0].server_source = null;
  check("R5: the protocol 0–100 number may not be remapped onto 300–850 (its scale is 0–100, and it has no such map)",
    has(run({ browser: b5 }), "scale_map_target_scale_mismatch:assets/js/dashboard-score.js#drawLedger"));
  const b6 = clone(browser); b6.scale_maps[0].model = "rwa-asset-heuristic@browser-2026";
  check("R5: a remap authorised by a retired family fails", has(run({ browser: b6 }), "scale_map_model_retired:"));
  const b7 = clone(browser); b7.scale_maps[0].state = "registered_display"; b7.scale_maps[0].model = "none";
  check("R5: a remap marked registered but naming no model fails", has(run({ browser: b7 }), "scale_map_model_unnamed:"));
  const b8 = clone(browser); b8.scale_maps[0].maps = [{ from: [0, 20], to: [300, 850] }];
  check("R5: a remap from a source scale other than the 0–100 composite fails", has(run({ browser: b8 }), "scale_map_source_scale_unsupported:"));

  check("R6: the server remap must use the registry's base and span",
    has(run({ sources: { "worker/lib/score.js": sources["worker/lib/score.js"].replace("(Hs / 100) * 550", "(Hs / 100) * 500") } }), "server_remap_absent:300+x/100*550:worker/lib/score.js"));
  check("R6: a server source that cannot be read fails", has(run({ sources: {} }), "server_source_unread:worker/lib/score.js"));

  const fams = declaredFamilies(base).families;
  check("R7: 0–100 → 300–850 is allowed only as wallet-credit's own transformation",
    scaleMapAllowed({ from: [0, 100], to: [300, 850] }, parseModelRef("wallet-credit@2026.11"), fams) === null &&
    scaleMapAllowed({ from: [0, 100], to: [300, 850] }, parseModelRef("protocol-safety"), fams) === "scale_map_target_scale_mismatch" &&
    scaleMapAllowed({ from: [300, 850], to: [0, 100] }, parseModelRef("wallet-credit"), fams) === "scale_map_source_scale_unsupported" &&
    scaleMapAllowed({ from: [0, 100], to: [300, 850] }, parseModelRef("rwa-risk"), fams) === "scale_map_target_scale_undeclared" &&
    scaleMapAllowed({ from: [0, 100], to: [300, 850] }, parseModelRef("wallet-credit@2026.12"), fams) === "scale_map_model_version_mismatch" &&
    scaleMapAllowed({ from: [0, 100], to: [300, 850] }, null, fams) === "scale_map_model_unnamed");
  check("R7: a risk_severity 0–100 asset score is never mapped onto the wallet scale (no class family declares a scale)",
    classParams.every(({ doc }) => scaleMapAllowed({ from: [0, 100], to: [300, 850] }, parseModelRef(doc.family_id), fams) !== null));
}

// ── parsers ────────────────────────────────────────────────────────────────
{
  check("cardIdentity strips a sub-class parenthetical", JSON.stringify(cardIdentity("# Model card: stablecoin (Fiat-backed) · stablecoin-risk@0.1.0-draft\n")) ===
    JSON.stringify({ label: "stablecoin", family_id: "stablecoin-risk", version: "0.1.0-draft" }));
  check("cardIdentity refuses the template placeholder", cardIdentity("# Model card: <class> · <family>@<version>") === null);
  check("parseModelRef takes family and family@version, refuses prose",
    parseModelRef("wallet-credit").version === null && parseModelRef("wallet-credit@2026.11").version === "2026.11" && parseModelRef("asset-risk bands (#178)") === null);
}

// ── independent oracles ────────────────────────────────────────────────────
{
  const wc = LEGACY_MODELS.find((m) => m.family.family_id === "wallet-credit").params;
  const MIN = BigInt(wc.scale.min), SPAN = BigInt(wc.scale.max - wc.scale.min);
  // Exact: base = min + round_half_up(hs100 * span / 10000), hs100 = Hs × 100 as an integer.
  const exact = (hs100) => { const n = BigInt(hs100) * SPAN, d = 10000n, q = n / d, r = n % d; return Number(MIN + q + (2n * r >= d ? 1n : 0n)); };
  const float = (Hs) => Math.round(300 + (Hs / 100) * 550); // the literal both score.js and dashboard-score.js apply
  let bad = [];
  for (let h = 0; h <= 10000; h++) if (float(h / 100) !== exact(h)) bad.push(h / 100);
  check("oracle: the float remap equals exact half-up rounding on every hundredth of 0–100 (10,001 points)", bad.length === 0, bad.slice(0, 10));
  const W = Object.values(wc.pillar_weights).map((w) => Math.round(w * 100));
  bad = []; let n = 0;
  for (let a = 0; a <= 100; a += 10) for (let b = 0; b <= 100; b += 10) for (let c = 0; c <= 100; c += 10) for (let d = 0; d <= 100; d += 10) for (let e = 0; e <= 100; e += 10) {
    n++;
    const p = [a, b, c, d, e];
    const Hs = p.reduce((s, v, i) => s + wc.pillar_weights[Object.keys(wc.pillar_weights)[i]] * v, 0);
    const hs100 = p.reduce((s, v, i) => s + W[i] * v, 0);
    if (float(Hs) !== exact(hs100)) bad.push(p);
  }
  check(`oracle: registry-weighted pillar composites remap exactly (${n} combinations)`, bad.length === 0, bad.slice(0, 5));
  check("the dashboard ledger applies the same literal remap as the server",
    /300 \+ \(data\.raw_h_s \/ 100\) \* 550/.test(read("assets/js/dashboard-score.js")) && serverRemapProblems(read("assets/js/dashboard-score.js"), { scale: wc.scale }).length === 0);
  check("bands.js SCORE_MIN/SCORE_MAX equal the registry scale", SCORE_MIN === wc.scale.min && SCORE_MAX === wc.scale.max);
  const off = [];
  for (let s = wc.scale.min; s <= wc.scale.max; s++) {
    const f = fractionOf(s);
    if (f !== (s - wc.scale.min) / (wc.scale.max - wc.scale.min) || Math.round(wc.scale.min + f * (wc.scale.max - wc.scale.min)) !== s) off.push(s);
  }
  check("oracle: the worker's 300–850 → 0–1 fraction is exact and round-trips on every integer score", off.length === 0, off.slice(0, 10));
  check("fractionOf clamps outside the scale and refuses non-numbers to 0", fractionOf(200) === 0 && fractionOf(900) === 1 && fractionOf(NaN) === 0 && fractionOf(null) === 0);
}

// ── open findings, pinned ──────────────────────────────────────────────────
{
  const counts = Object.fromEntries(Object.entries(real.open).map(([k, v]) => [k, v.length]));
  for (const [k, v] of Object.entries(real.open)) console.log(`OPEN  ${k}: ${v.length}${v.length ? "  " + v.join("; ") : ""}`);
  // draft_identity_incomplete: derivative/native/nft parameter documents leave
  //   quantity, direction and horizon null (they abstain; research owns them).
  // retired_model_in_browser: rwa-grade-bands.js still labels the RWA pages
  //   from rwa-asset-heuristic@browser-2026, which LEGACY_MODELS registers as
  //   retired (#121/#190).
  // unregistered_*: 0 since defi-onchain.js#preliminaryScore was removed
  //   (owner decision 2026-12-18, Option B).
  const PINNED = { draft_identity_incomplete: 3, retired_model_in_browser: 1, unregistered_scale_maps: 0, unregistered_composites: 0, card_family_undeclared: 0 };
  const grew = Object.keys(PINNED).filter((k) => counts[k] > PINNED[k]);
  const fell = Object.keys(PINNED).filter((k) => counts[k] < PINNED[k]);
  check("no open finding grew past its pin", grew.length === 0, { counts, PINNED });
  check("no open finding fell without lowering its pin", fell.length === 0, { counts, PINNED });
}

// ── documentation agrees ───────────────────────────────────────────────────
{
  const doc = read("docs/models/inventory-reconciliation.md");
  check("the reconciliation doc names every rule R1–R7", ["R1", "R2", "R3", "R4", "R5", "R6", "R7"].every((r) => doc.includes(`**${r}**`)));
  check("the reconciliation doc says it is not a register", /not a register/i.test(doc));
  check("the reconciliation doc records the preliminary-score decision (Option B, 2026-12-18)",
    /defi-onchain\.js#preliminaryScore/.test(doc) && /Decided 2026-12-18: Option B/.test(doc));
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
