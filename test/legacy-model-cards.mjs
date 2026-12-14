// #524: model cards for the three live legacy models.
//
// Checks:
//   - Each card passes the class-gate card check (cardProblems): every template heading,
//     none empty, no refused wording. The cards live in docs/models/cards/legacy/,
//     which the class-gate and class-acceptance card scans do not recurse into.
//   - Each card states its validation status in the sentence the surfaces
//     must carry.
//   - Each card's weight and band tables equal the registry parameter
//     document (LEGACY_MODELS) and the engine constants that serve the
//     number.
//   - The issue's three failing fixtures fail.
//
// Strict expected failures, owned elsewhere:
//   - `card_ref` on the registry entries (S08, worker/lib/model-registry.js);
//   - the status sentence on the shared surfaces (methodology.md, api.md, the
//     wallet breakdown and the protocol score view).
// Each fails this suite, asking for its entry to be removed, once it starts
// passing.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cardProblems, CARD_HEADINGS } from "../worker/lib/class-gate.js";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { PILLAR_WEIGHTS as WALLET_WEIGHTS, BANDS as WALLET_BANDS, SCORE_MODEL_VERSION } from "../worker/lib/score.js";
import { PILLAR_WEIGHTS as PROTOCOL_WEIGHTS, COMPONENT_WEIGHTS, MIN_COVERAGE, band as protocolBand } from "../worker/lib/protocol-score.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const KNOWN_GAPS = {
  "registry:card_ref": "S08: set card_ref on the legacy entries (#524)",
  "surface:methodology-wallet": "shared methodology.md §1 hunk (#524)",
  "surface:methodology-protocol": "shared methodology.md §3 hunk (#524)",
  "surface:api-protocol": "shared api.md §3A hunk (#524)",
  "surface:api-wallet": "shared api.md §3B hunk (#524)",
  "surface:dashboard-score": "shared assets/js/dashboard-score.js hunk (#524)",
  "surface:risk-badge": "shared assets/js/risk-badge.js hunk (#524)",
};
function knownGap(id, name, cond, detail) {
  const owner = KNOWN_GAPS[id];
  if (!owner) return check(name, cond, detail);
  if (cond) check(name + ` — listed as expected failure (${owner}) but now passes; remove it from KNOWN_GAPS`, false, detail);
  else console.log(`XFAIL ${name}  [${owner}]`);
}

// The sentence every surface that shows the number must carry, taken from the cards.
export const STATUS_SENTENCES = Object.freeze(["Not yet validated against outcomes.", "It does not state a probability of default, loss or exploit."]);
const carriesStatus = (text) => STATUS_SENTENCES.every((s) => text.includes(s));

function section(md, heading) {
  const m = new RegExp("^##\\s+" + heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$", "m").exec(md);
  if (!m) return "";
  const rest = md.slice(m.index + m[0].length);
  const next = rest.search(/^##\s+/m);
  return next === -1 ? rest : rest.slice(0, next);
}
// Rows "| `key` | ... | number |" of the first table in a section whose header starts with `first`.
function table(md, heading, first) {
  const s = section(md, heading);
  const start = s.indexOf(`| ${first} |`);
  if (start === -1) return null;
  const rows = [];
  for (const line of s.slice(start).split("\n").slice(2)) {
    if (!line.startsWith("|")) break;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    const key = (cells[0].match(/^`([^`]+)`$/) || [])[1];
    rows.push({ key, cells, last: Number(cells[cells.length - 1]) });
  }
  return rows;
}
const asMap = (rows) => Object.fromEntries((rows || []).map((r) => [r.key, r.last]));
const same = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

const CARDS = [
  { file: "docs/models/cards/legacy/wallet-credit.md", family: "wallet-credit" },
  { file: "docs/models/cards/legacy/wallet-health-legacy.md", family: "wallet-health-legacy" },
  { file: "docs/models/cards/legacy/protocol-safety.md", family: "protocol-safety" },
];
const reg = (fam) => LEGACY_MODELS.find((m) => m.family.family_id === fam);

for (const c of CARDS) {
  const md = read(c.file);
  const m = reg(c.family);
  check(`${c.family}: card passes the class-gate card check (headings, none empty, no refused wording)`, cardProblems({ markdown: md }).length === 0, cardProblems({ markdown: md }));
  check(`${c.family}: title names the registry version ${c.family}@${m.version}`, md.split("\n")[0].includes(`${c.family}@${m.version}`), md.split("\n")[0]);
  check(`${c.family}: "Validation status" carries the status sentences`, carriesStatus(section(md, "Validation status")), section(md, "Validation status").slice(0, 200));
  check(`${c.family}: weights table equals the registry parameter document`, same(asMap(table(md, "Dimensions and features", "Pillar")), m.params.pillar_weights),
    { card: asMap(table(md, "Dimensions and features", "Pillar")), registry: m.params.pillar_weights });
  knownGap("registry:card_ref", `${c.family}: registry entry carries card_ref = ${c.file}`, m.card_ref === c.file || m.family.card_ref === c.file, { card_ref: m.card_ref ?? null });
}

// Wallet credit: the card, the registry and the engine agree.
{
  const md = read("docs/models/cards/legacy/wallet-credit.md");
  const m = reg("wallet-credit");
  check("wallet-credit: registry version is the engine's SCORE_MODEL_VERSION", m.version === SCORE_MODEL_VERSION);
  check("wallet-credit: card weights equal PILLAR_WEIGHTS in worker/lib/score.js", same(asMap(table(md, "Dimensions and features", "Pillar")), WALLET_WEIGHTS));
  const bands = asMap(table(md, "Direction, horizon and bands", "Band"));
  check("wallet-credit: card band floors equal the registry bands and BANDS",
    same(bands, Object.fromEntries(m.params.bands.map((b) => [b.key, b.floor]))) && same(bands, Object.fromEntries(WALLET_BANDS.map((b) => [b.key, b.floor]))), bands);
  check("wallet-credit: card lists both abstention reasons from the registry", m.params.abstention_reasons.every((r) => md.includes("`" + r + "`")));
  check("wallet-credit: \"Uses it must not be put to\" names repayment capacity, identity, protocol and portfolio risk",
    ["repayment capacity", "identity", "protocol", "portfolio risk"].every((w) => section(md, "Uses it must not be put to").toLowerCase().includes(w)));
}
// Legacy wallet health: weights and adjustments equal the registry entry.
{
  const md = read("docs/models/cards/legacy/wallet-health-legacy.md");
  const m = reg("wallet-health-legacy");
  check("wallet-health-legacy: card adjustments equal the registry entry", same(asMap(table(md, "Dimensions and features", "Adjustment")), m.params.adjustments),
    asMap(table(md, "Dimensions and features", "Adjustment")));
  check("wallet-health-legacy: card says no route computes it any more", /No route computes it any more/.test(md));
}
// Protocol safety: the card, the registry and the served model agree.
{
  const md = read("docs/models/cards/legacy/protocol-safety.md");
  const m = reg("protocol-safety");
  check("protocol-safety: card weights equal PILLAR_WEIGHTS in worker/lib/protocol-score.js", same(asMap(table(md, "Dimensions and features", "Pillar")), PROTOCOL_WEIGHTS));
  check("protocol-safety: card component weights equal COMPONENT_WEIGHTS", same(asMap(table(md, "Dimensions and features", "Component")), COMPONENT_WEIGHTS),
    asMap(table(md, "Dimensions and features", "Component")));
  const bands = asMap(table(md, "Direction, horizon and bands", "Band"));
  check("protocol-safety: card band floors equal the registry bands", same(bands, Object.fromEntries(m.params.bands.map((b) => [b.key, b.floor]))), bands);
  check("protocol-safety: card band floors are where band() changes", Object.entries(bands).every(([k, f]) => protocolBand(f) === k && (f === 0 || protocolBand(f - 1) !== k)));
  check("protocol-safety: card states the served MIN_COVERAGE", section(md, "Required and optional inputs").includes(`(${MIN_COVERAGE})`));
}

// The issue's three fixtures fail as described.
{
  const good = read("docs/models/cards/legacy/wallet-credit.md");
  const emptyVs = good.replace(/(## Validation status\n)[\s\S]*?(\n## Change history)/, "$1\n$2");
  check("fixture: a legacy card with an empty \"Validation status\" is rejected", cardProblems({ markdown: emptyVs }).includes("card_section_empty:Validation status"), cardProblems({ markdown: emptyVs }));
  const refused = good.replace("## Intended use\n", "## Intended use\nThe score is guaranteed to reflect repayment.\n");
  check("fixture: a legacy card with a refused word is rejected", cardProblems({ markdown: refused }).includes("card_banned_word:guaranteed"));
  const page = `<section><h2>Your score</h2><p>DeFi Score 712 · Good</p><p>Rule-based index of on-chain behaviour.</p></section>`;
  check("fixture: a page that renders the wallet number without the status sentences fails the surface check", !carriesStatus(page));
  check("the surface check passes once both sentences are present", carriesStatus(page + `<p>${STATUS_SENTENCES.join(" ")}</p>`));
  check("the cards' headings are exactly the template's", CARD_HEADINGS.length === 12);
}

// Surfaces that explain the number (shared files: hunks proposed, not edited here).
{
  const meth = read("methodology.md");
  const wSec = meth.slice(meth.indexOf("## 1. Wallet Score"), meth.indexOf("## 3. Protocol Safety Score"));
  const pSec = meth.slice(meth.indexOf("## 3. Protocol Safety Score"), meth.indexOf("## 4. Data Sources"));
  const api = read("api.md");
  const aP = api.slice(api.indexOf("### A. Protocol Safety Score"), api.indexOf("### B. Wallet credit score"));
  const aW = api.slice(api.indexOf("### B. Wallet credit score"), api.indexOf("### C. NFT collections"));
  knownGap("surface:methodology-wallet", "methodology.md §1–2 (wallet) carries the status sentences", carriesStatus(wSec));
  knownGap("surface:methodology-protocol", "methodology.md §3 (protocol) carries the status sentences", carriesStatus(pSec));
  knownGap("surface:api-protocol", "api.md §3A carries the status sentences", carriesStatus(aP));
  knownGap("surface:api-wallet", "api.md §3B carries the status sentences", carriesStatus(aW));
  knownGap("surface:dashboard-score", "the wallet score breakdown (assets/js/dashboard-score.js) carries the status sentences", carriesStatus(read("assets/js/dashboard-score.js")));
  knownGap("surface:risk-badge", "the protocol score view (assets/js/risk-badge.js) carries the status sentences", carriesStatus(read("assets/js/risk-badge.js")));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
