/* Facts the static site restates about the scoring engine.
 *
 * The engine's constants live in the worker. The site cannot import them —
 * Jekyll renders Liquid against `_config.yml` and Markdown — so a handful of
 * facts are necessarily duplicated as prose and YAML. Duplicated facts drift,
 * and these ones did: `methodology.md` claimed the model was `2026.09` while
 * `SCORE_MODEL_VERSION` had moved to `2026.11`, and three pages still said the
 * platform scored three chains months after five went live. A design set built
 * against the site rather than the code inherited every one of those errors.
 *
 * This suite is the pin. It fails the build whenever the copy and the
 * constants disagree, so bumping `SCORE_MODEL_VERSION` or promoting a chain to
 * Tier 1 forces the prose to move in the same commit.
 *
 * It reads the SOURCE files first, so a failure names the file to edit, and
 * then checks the same facts on the GENERATED HTML (scripts/build-site.mjs,
 * built once into a temp directory; BUILT_SITE_DIR reads an existing build),
 * which is what visitors are served (#79).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";
import {
  SCORE_MODEL_VERSION, BANDS, bandForScore, PILLAR_WEIGHTS, coverageOf,
} from "../worker/lib/score.js";
import { INTEL_RISK_PROFILES } from "../worker/handlers/intel-telemetry.js";
import { CHAINS } from "../worker/lib/chains.js";
import { BAND_META, UNKNOWN_BAND, MARK_PATHS, fractionOf } from "../worker/lib/bands.js";
import { band as protocolBand } from "../worker/lib/protocol-score.js";
import { builtSite, BUILT_SITE_TIME } from "./lib/built-site.mjs";
import { publishedFiles } from "./lib/claims-lint.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const config = read("_config.yml");
const methodology = read("methodology.md");

/* ---------- model version ---------- */

// `model_version: "2026.11"` under the `defi:` block.
const cfgVersion = (config.match(/^\s{2}model_version:\s*"([^"]+)"/m) || [])[1];

check("_config.yml declares defi.model_version", !!cfgVersion, { cfgVersion });
check(
  "_config.yml model_version equals SCORE_MODEL_VERSION",
  cfgVersion === SCORE_MODEL_VERSION,
  { cfgVersion, SCORE_MODEL_VERSION },
);

// methodology.md §1.9 states the current version in prose: "currently `2026.11`".
const proseVersion = (methodology.match(/currently\s+`([0-9]{4}\.[0-9]{2})`/) || [])[1];
check("methodology.md states a current model version", !!proseVersion, { proseVersion });
check(
  "methodology.md current version equals SCORE_MODEL_VERSION",
  proseVersion === SCORE_MODEL_VERSION,
  { proseVersion, SCORE_MODEL_VERSION },
);

// The version history in the same section must actually contain the current
// version — a bump that adds the constant but no history entry leaves readers
// unable to tell what changed between two scores they hold.
check(
  "methodology.md version history includes the current version",
  new RegExp("`" + SCORE_MODEL_VERSION.replace(".", "\\.") + "`").test(methodology),
  { SCORE_MODEL_VERSION },
);

/* ---------- band ranges ---------- */

// "What the numbers mean" repeats the band tables of §1.6 and §3.5, so all
// three are held to the code that sets the bands.
{
  const between = (from, to) => { const i = methodology.indexOf(from); return i < 0 ? "" : methodology.slice(i, methodology.indexOf(to, i + 1)); };
  const rangesIn = (text) => [...text.matchAll(/\*\*(\w+)\*\*(?: \|)? (\d+) – (\d+)/g)].map((m) => `${m[1]} ${m[2]}-${m[3]}`);
  const summaryRow = (name) => between("## What the numbers mean", "\n---\n").split("\n").find((l) => l.startsWith(`| **${name}**`)) || "";
  const wallet = BAND_META.map((b) => `${b.label} ${b.floor}-${b.ceil}`);
  const protocol = [];
  for (let n = 100, top = 100; n >= 0; n--) if (n === 0 || protocolBand(n - 1) !== protocolBand(n)) {
    protocol.push(`${protocolBand(n).replace(/^./, (c) => c.toUpperCase())} ${n}-${top}`);
    top = n - 1;
  }
  const same = (a, b) => a.length > 0 && a.join() === b.join();
  check("methodology.md: the summary and §1.6 give every wallet band with the range of the code",
    same(rangesIn(summaryRow("Wallet Score")), wallet) && same(rangesIn(between("### 1.6 Bands", "### 1.7")), wallet),
    { wallet, summary: rangesIn(summaryRow("Wallet Score")), section: rangesIn(between("### 1.6 Bands", "### 1.7")) });
  check("methodology.md: the summary and §3.5 give every protocol band with the range of the code",
    same(rangesIn(summaryRow("Protocol Safety Score")), protocol) && same(rangesIn(between("### 3.5 Protocol bands", "### 3.6")), protocol),
    { protocol, summary: rangesIn(summaryRow("Protocol Safety Score")), section: rangesIn(between("### 3.5 Protocol bands", "### 3.6")) });
  const asset = summaryRow("Asset risk rating");
  check("methodology.md: the summary says the asset scale is a demo, runs the other way and has no ranges yet",
    /demo, not published/.test(asset) && /higher means more risk/.test(asset) && /not set yet/.test(asset) && rangesIn(asset).length === 0, asset);
}

/* ---------- scored chains ---------- */

const tier1 = CHAINS.filter((c) => c.tier === 1).map((c) => c.name);

// The `scored_chains:` YAML list under `defi:`, as authored.
const listBlock = (config.match(/^\s{2}scored_chains:\n((?:\s{4}-\s.+\n)+)/m) || [])[1] || "";
const cfgChains = listBlock
  .split("\n")
  .map((l) => l.replace(/^\s*-\s*/, "").trim())
  .filter(Boolean);

check("_config.yml declares defi.scored_chains", cfgChains.length > 0, { cfgChains });
check(
  "_config.yml scored_chains matches the Tier-1 chain set, in order",
  cfgChains.length === tier1.length && cfgChains.every((c, i) => c === tier1[i]),
  { cfgChains, tier1 },
);

/* ---------- no page still claims the old three-chain coverage ---------- */

// Every Tier-1 chain is scored by default, so any page that enumerates the
// scored set must name all of them. This catches the specific stale phrasing
// that survived three model versions, in whatever file it reappears in.
const PROSE_PAGES = [
  "_config.yml",
  "index.html",
  "methodology.md",
  "dashboard/score.html",
  "_includes/site-footer.html",
  "_data/footer.yml",
];

for (const page of PROSE_PAGES) {
  const text = read(page);
  // The exact stale construction: an Ethereum/Arbitrum/Polygon list with the
  // two other Tier-1 chains conspicuously absent from it.
  const stale = /Ethereum,\s*Arbitrum,?\s*and\s*Polygon/i.test(text);
  check(`${page} does not claim the stale three-chain coverage`, !stale, { page });
}

/* ---------- footer tagline: sentence in data, chains from config ---------- */

// The tagline is prose, so it lives with the rest of the footer's copy — but
// the chain list inside it is a fact, so it is substituted rather than typed.
// A typo in either half of that contract renders the literal `%CHAINS%` to
// every visitor, which no other check would catch.
const footerData = read("_data/footer.yml");
const footerInc = read("_includes/site-footer.html");
check("_data/footer.yml holds the brand tagline", /^tagline:\s*>/m.test(footerData), null);
check("the tagline defers its chain list to the %CHAINS% placeholder",
  footerData.includes("%CHAINS%"), null);
check("site-footer.html substitutes %CHAINS% from defi.scored_chains",
  footerInc.includes('replace: "%CHAINS%"') && footerInc.includes("site.defi.scored_chains"),
  null);

/* ---------- footer review date: a human record, not the build clock ----------
 *
 * The footer said "Last security review: {{ site.time | date: '%b %Y' }}", so
 * every deploy claimed a review that month and the claim could never go
 * stale, which is exactly what a review date exists to do. The date now lives
 * in `_config.yml` under defi.security_review, where only a commit can move
 * it, and is pinned to the "last reviewed" line in SECRETS.md, the record it
 * is sourced from. The render time stays, labelled as what it is.
 */
// Start at the "Model" line: the copyright year above it legitimately uses
// 'now' and is not part of the "·"-separated status line.
const metaStart = footerInc.indexOf("Model {{");
const meta = metaStart >= 0 ? footerInc.slice(metaStart, footerInc.indexOf("</footer>", metaStart)) : "";
// The status line is "·"-separated clauses; pick out the ones about a review.
// Liquid comments are dropped first so prose explaining the change is not
// mistaken for the clause itself.
const reviewClauses = meta
  .replace(/\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}/g, "")
  .split("·")
  .filter((c) => /review|audit/i.test(c));
check("site-footer.html states a review date in the meta line", reviewClauses.length > 0, { meta });
for (const clause of reviewClauses) {
  // site.time and 'now' both move on every build, so neither may feed it.
  check("the footer review date is not derived from the build time",
    !/site\.time|['"]now['"]/.test(clause), { clause: clause.trim() });
  check("the footer review date reads defi.security_review from _config.yml",
    /site\.defi\.security_review\.date/.test(clause), { clause: clause.trim() });
}
check("the footer still labels the build time as the page render time",
  /Page rendered \{\{\s*site\.time/.test(meta), null);

const cfgReview = (config.match(/^\s{2}security_review:\s*\n(?:\s{4}#.*\n)*\s{4}date:\s*"(\d{4}-\d{2}-\d{2})"/m) || [])[1];
const secretsReview = (read("SECRETS.md").match(/Audit status \(last reviewed:\s*(\d{4}-\d{2}-\d{2})\)/) || [])[1];
check("_config.yml records defi.security_review.date", !!cfgReview, { cfgReview });
check("defi.security_review.date matches the SECRETS.md audit it cites",
  !!cfgReview && cfgReview === secretsReview, { cfgReview, secretsReview });

// The landing page's own headline count must equal the full registry, not the
// Tier-1 subset — the two numbers are different claims and both appear there.
const landing = read("index.html");
check(
  `index.html states the full registry size (${CHAINS.length} chains supported)`,
  landing.includes(`${CHAINS.length} chains supported`),
  { total: CHAINS.length },
);
for (const name of tier1) {
  check(`index.html names Tier-1 chain ${name}`, landing.includes(name.split(" ")[0]), { name });
}

/* ---------- the score band vocabulary, both halves ----------
 *
 * worker/lib/bands.js and assets/js/score-bands.js are the same table written
 * twice, because the browser and the Worker are two bundles that cannot import
 * each other: wrangler's entry is worker/index.js, `_site` is a static asset
 * directory rather than part of that module graph, and assets/js/* are plain
 * IIFEs with no exports. The duplication is structural and permanent.
 *
 * This is the pin. It is executable rather than a regex over source text —
 * score-bands.js assigns to globalThis and touches no DOM, so Node can load it
 * and the two implementations can be compared by behaviour, not by shape.
 * That distinction matters: a structural deep-equal written after both copies
 * have already drifted passes happily. Comparing every score does not.
 */

const noWindow = typeof globalThis.window === "undefined";
check("the browser band table loads without a DOM", noWindow, { window: typeof globalThis.window });
await import("../assets/js/score-bands.js");
const B = globalThis.DefiBands;
check("score-bands.js defines globalThis.DefiBands", !!B, null);

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// 1. Numeric/semantic axis, against worker/lib/score.js — the model authority.
check(
  "browser BANDS match worker BANDS on key, label and floor, in order",
  eq(B.BANDS.map((b) => [b.key, b.label, b.floor]), BANDS.map((b) => [b.key, b.label, b.floor])),
  { browser: B.BANDS.map((b) => [b.key, b.label, b.floor]), worker: BANDS.map((b) => [b.key, b.label, b.floor]) },
);

// 2. Presentation axis, against worker/lib/bands.js.
check(
  "browser BANDS match worker BAND_META on ceil, colour, glyph and mark",
  eq(B.BANDS.map((b) => [b.key, b.ceil, b.color, b.glyph, b.mark]),
     BAND_META.map((b) => [b.key, b.ceil, b.color, b.glyph, b.mark])),
  { browser: B.BANDS.map((b) => [b.key, b.ceil, b.color, b.glyph, b.mark]),
    worker: BAND_META.map((b) => [b.key, b.ceil, b.color, b.glyph, b.mark]) },
);
check(
  "the unscored state agrees across both halves",
  eq([B.UNKNOWN.key, B.UNKNOWN.label, B.UNKNOWN.color, B.UNKNOWN.glyph, B.UNKNOWN.mark],
     [UNKNOWN_BAND.key, UNKNOWN_BAND.label, UNKNOWN_BAND.color, UNKNOWN_BAND.glyph, UNKNOWN_BAND.mark]),
  { browser: B.UNKNOWN, worker: UNKNOWN_BAND },
);

// 3. Behavioural axis. This is the assertion that would actually have caught
//    the historical 750/670/580 drift: it compares outputs, not declarations,
//    so a copied-but-subtly-wrong comparison (`>` where the other has `>=`)
//    fails here even though every structural check above still passes.
let bandMismatch = null;
let fracMismatch = null;
for (let s = 300; s <= 850; s++) {
  if (!bandMismatch && B.keyFor(s) !== bandForScore(s)) {
    bandMismatch = { score: s, browser: B.keyFor(s), worker: bandForScore(s) };
  }
  // Strict === on the double, not toFixed: the two gauges must land on the
  // same pixel, and a difference in the fifth decimal is still a difference.
  if (!fracMismatch && B.fraction(s) !== fractionOf(s)) {
    fracMismatch = { score: s, browser: B.fraction(s), worker: fractionOf(s) };
  }
}
check("both halves agree on the band of every score from 300 to 850", !bandMismatch, bandMismatch);
check("both halves agree on the scale fraction of every score", !fracMismatch, fracMismatch);

const ODD = [299, 851, 0, -1, NaN, Infinity, -Infinity, null, undefined, "700", {}];
const oddBad = ODD.filter((v) => {
  const finite = typeof v === "number" && Number.isFinite(v);
  if (finite) return false; // 299/851/0/-1 clamp rather than degrade; covered below
  return B.keyFor(v) !== "unknown" || B.fraction(v) !== 0;
});
check("non-numeric and non-finite inputs read as unknown with fraction 0", oddBad.length === 0, oddBad);
check("out-of-range scores clamp rather than escape the scale",
  B.fraction(299) === 0 && B.fraction(851) === 1 && fractionOf(299) === 0 && fractionOf(851) === 1,
  { lo: B.fraction(299), hi: B.fraction(851) });

// 4. Palette sanity. A table that silently collapses two bands onto one hex
//    breaks the colour claim without breaking any equality above — and the
//    glyph is the fallback for exactly the readers colour already fails.
const allMeta = B.BANDS.concat([B.UNKNOWN]);
check("every band colour is a 6-digit hex",
  allMeta.every((b) => /^#[0-9a-f]{6}$/.test(b.color)), allMeta.map((b) => b.color));
check("no two bands share a colour",
  new Set(allMeta.map((b) => b.color)).size === allMeta.length, allMeta.map((b) => b.color));
check("no two bands share a glyph",
  new Set(allMeta.map((b) => b.glyph)).size === allMeta.length, allMeta.map((b) => b.glyph));
check("every glyph is a single code point",
  allMeta.every((b) => [...b.glyph].length === 1), allMeta.map((b) => b.glyph));
check("the estimated glyph is not a band glyph",
  !allMeta.some((b) => b.glyph === B.ESTIMATED_GLYPH), B.ESTIMATED_GLYPH);

/* The 0–100 pillar scale is a DIFFERENT scale from the 300–850 band, and the
 * credential puts the two side by side. score-breakdown.js used to label a
 * pillar "Excellent / Good / Fair" at 80/60/40 — the same three words the band
 * table uses at 720/660/580 — so one word meant two things depending on which
 * number it sat next to. Keep them provably apart. */
const pillarMeta = B.PILLAR_TIERS.concat([B.PILLAR_UNKNOWN]);
const bandWords = allMeta.map((b) => b.label.toLowerCase());
const pillarWords = pillarMeta.map((t) => t.label.toLowerCase());
check("no pillar tier borrows a band's word",
  !pillarWords.some((w) => bandWords.includes(w)),
  pillarWords.filter((w) => bandWords.includes(w)));
check("no pillar tier borrows a band's glyph",
  !pillarMeta.some((t) => allMeta.some((b) => b.glyph === t.glyph && t.key !== "none")),
  pillarMeta.map((t) => t.glyph));
// Ordinal at a glance: each step down fills one fewer slot, and every tier is
// the same width so they line up in a column.
check("pillar tier glyphs are a constant-width ramp",
  B.PILLAR_TIERS.every((t, i) => [...t.glyph].length === 3 &&
    [...t.glyph].filter((c) => c === "▰").length === B.PILLAR_TIERS.length - 1 - i),
  B.PILLAR_TIERS.map((t) => t.glyph));
check("pillar tiers are ordered by descending floor and cover 0",
  pillarMeta.slice(0, -1).every((t, i, a) => i === 0 || a[i - 1].floor > t.floor) &&
  B.PILLAR_TIERS[B.PILLAR_TIERS.length - 1].floor === 0,
  B.PILLAR_TIERS.map((t) => t.floor));
check("a pillar value with no data is not a pillar value of zero",
  B.pillarTier(null).key === "none" && B.pillarTier(0).key !== "none",
  { none: B.pillarTier(null).key, zero: B.pillarTier(0).key });
// The four pillar SOURCES are the honest-disclosure axis: observed, read with
// no activity there, could not be read (estimated), no value at all. None of
// the last three may render as "observed", or as each other.
const sources = Object.keys(B.SOURCES).map((k) => B.SOURCES[k]);
check("pillar sources are four, with distinct glyphs and labels",
  sources.length === 4 && new Set(sources.map((s2) => s2.glyph)).size === 4 && new Set(sources.map((s2) => s2.label)).size === 4,
  sources.map((s2) => [s2.glyph, s2.label]));
check("an estimated pillar reports as estimated, not observed",
  B.sourceFor(false, true).key === "estimated" && B.sourceFor(true, true).key === "observed" &&
  B.sourceFor(true, false).key === "absent",
  null);
check("no activity is only reported for a read known to have worked; anything else stays estimated",
  B.sourceFor(false, true, false).key === "inactive" && B.sourceFor(false, true, true).key === "estimated" &&
  B.sourceFor(false, true, undefined).key === "estimated" && B.sourceFor(true, true, false).key === "observed" &&
  B.sourceFor(false, false, false).key === "absent",
  null);
check("the words for no activity and for an unread source do not overlap",
  B.SOURCES.inactive.label === "no activity found" && !/read|estimat/i.test(B.SOURCES.inactive.label + B.SOURCES.inactive.note) &&
  /could not be read/i.test(B.SOURCES.estimated.label) && !/no activity|found/i.test(B.SOURCES.estimated.label + B.SOURCES.estimated.note),
  sources.map((s2) => s2.note));
check("docs/state-vocabulary.md names both neutral states in the page's words",
  [B.SOURCES.inactive, B.SOURCES.estimated].every((s2) => read("docs/state-vocabulary.md").includes(`**${s2.label}** (${s2.glyph})`)), null);
check("both neutral states state the neutral value the engine uses",
  [B.SOURCES.inactive, B.SOURCES.estimated].every((s2) => /neutral 50/.test(s2.note)) && !B.SOURCES.observed.note && !B.SOURCES.absent.note, null);
check("every band has a mark path the card can draw",
  B.BANDS.every((b) => typeof MARK_PATHS[b.mark] === "string") && B.UNKNOWN.mark === "ring",
  B.BANDS.map((b) => b.mark));

// 5. Copy axis: the published ranges are the table's, not hand-typed.
for (const b of BAND_META) {
  const range = `${b.floor}–${b.ceil}`;
  check(`index.html's legend states ${b.label} as ${range}`, landing.includes(`<em>${range}</em>`), { range });
}

/* ---------- the low-contrast token never colours text ----------
 *
 * --defi-text-mute / --ds-text-mute is #5a5a6a, which is 2.93:1 on the page
 * ground — below the 4.5:1 AA floor for body text and below 3:1 even for large
 * text. Both design systems keep it for hairlines and dividers, where contrast
 * rules do not apply, and both define a --*-text-muted at 4.7:1 for any text
 * that wants a third, quieter step. Nothing enforced that split, so a `color:`
 * reaching for the wrong one passed unnoticed.
 */
for (const sheet of ["assets/css/dashboard.css", "assets/css/landing.css", "assets/css/pricing.css"]) {
  const css = read(sheet);
  const bad = [...css.matchAll(/color:\s*var\(--(?:defi|ds)-text-mute\)/g)].length;
  check(`${sheet} does not colour text with the sub-AA token`, bad === 0, { bad });
}

/* ---------- the contribution bars sum to the weighted pillar score ----------
 *
 * The dashboard home used to plot pillar WEIGHTS — 35/25/15/10/15, identical
 * for every wallet on the platform — so the chart could not say anything about
 * the reader's own score. It now plots weight × value, and the point of those
 * five numbers is that they add up to `raw_h_s`, which is the first row of the
 * ledger on /dashboard/score/ and the number that maps onto 300–850. If they
 * stop adding up, the two pages are telling different stories about one score.
 */
await import("../assets/js/score-credential.js");
const CRED = globalThis.DefiCredential;
check("score-credential.js loads headless", !!CRED && typeof CRED.contribution === "function", null);

// The pillar set and weights the worker actually publishes.
const FIXTURE = [
  { name: "Loan reliability",    weight: 35, value: 65, real: true },
  { name: "Portfolio health",    weight: 25, value: 90, real: true },
  { name: "Liquidity provision", weight: 15, value: 79, real: true },
  { name: "Governance",          weight: 10, value: 50, real: false },
  { name: "Account age",         weight: 15, value: 85, real: true },
];
const contribSum = FIXTURE.reduce((s2, f) => s2 + CRED.contribution(f), 0);
const hs = (0.35 * 65) + (0.25 * 90) + (0.15 * 79) + (0.10 * 50) + (0.15 * 85);
check("the contributions sum to the engine's weighted composite",
  Math.abs(contribSum - hs) < 1e-9, { contribSum, hs });
check("that composite maps to the ledger's opening row",
  Math.round(300 + (contribSum / 100) * 550) === Math.round(300 + (hs / 100) * 550), null);
check("a pillar with no value contributes nothing rather than NaN",
  CRED.contribution({ weight: 35, value: null }) === 0 && CRED.contribution(null) === 0, null);
// An estimated pillar still contributes — it is held at neutral 50, not zero —
// and saying otherwise would understate the score it actually produced.
check("an estimated pillar still contributes its neutral value",
  CRED.contribution({ weight: 10, value: 50, real: false }) === 5, null);

/* ---------- the vocabulary is loaded before anything that reads it ----------
 *
 * DefiState.bandFor resolves window.DefiBands at call time, so a page missing
 * the tag renders fine until someone opens a score — a silent-until-clicked
 * failure. Pin the ordering instead.
 */
const CONSUMERS = [
  "dashboard.js", "dashboard-score.js", "dashboard-home.js",
  "dashboard-watchlist.js", "defi-onchain.js", "health-score.js",
  // Reads DefiBands.pillarTier for the factor modal's badge.
  "score-breakdown.js",
  // The shared gauge / coverage / contribution renderers.
  "score-credential.js",
  // The public score of any address.
  "score-lookup.js",
];
/* Match SCRIPT TAGS, not prose. This used to substring-search the whole file
 * for "/<file>.js", so an HTML comment naming a file registered as a load
 * site at the top of the page and failed the ordering against a tag 17KB below it. The thing
 * being asserted is tag order, so only src attributes count. */
/* The srcs are Liquid, not plain paths:
 *   src="{{ '/assets/js/dashboard.js' | relative_url }}?v={{ site.time | … }}"
 * so anything that stops at the first quote inside the attribute matches
 * nothing at all and the whole check passes vacuously. Stay inside the tag
 * with [^>] and take the last path segment ending in .js. */
const scriptSrcs = (html) =>
  [...html.matchAll(/<script\b[^>]*\ssrc=[^>]*?\/([A-Za-z0-9_-]+\.js)/g)]
    .map((m) => ({ file: m[1], at: m.index }));

for (const page of ["_layouts/dashboard.html", "_layouts/default.html", "index.html", "_includes/health-score.html"]) {
  const html = read(page);
  const tags = scriptSrcs(html);
  const used = CONSUMERS.filter((c) => tags.some((t) => t.file === c));
  if (!used.length) continue;
  const vocab = tags.find((t) => t.file === "score-bands.js");
  check(`${page} loads score-bands.js`, !!vocab, { used });
  for (const c of used) {
    const consumer = tags.find((t) => t.file === c);
    check(`${page} loads score-bands.js before ${c}`,
      vocab && consumer && vocab.at < consumer.at,
      { iVocab: vocab && vocab.at, consumer: consumer && consumer.at });
  }
}

/* ---------------------------------------------------------------------------
 * No first-party script in the dashboard layout may block the parser.
 *
 * Cloudflare Web Analytics measured LCP at P75 5,135ms and P90 9,916ms, with
 * 50% of loads Poor, and INP 100% Poor. The cause was twelve render-blocking
 * <script> tags per dashboard page: nine first-party files plus chart.js,
 * jspdf and jspdf-autotable, none of them deferred, all executing before the
 * page could paint. INP was the same wound: a main thread still busy running
 * those scripts cannot answer a click, which is why two unrelated elements
 * both measured ~1s.
 *
 * defer is what keeps this fixed AND what keeps the ordering check above
 * meaningful: deferred scripts execute in document order, so score-bands.js
 * still precedes its consumers. A single non-deferred tag reintroduced into
 * this layout would jump ahead of every deferred one, so this guard is about
 * correctness as much as speed.
 * ------------------------------------------------------------------------- */
{
  const layout = read("_layouts/dashboard.html");
  const tags = [...layout.matchAll(/<script\b[^>]*\ssrc=[^>]*?>/g)].map((m) => m[0]);
  const firstParty = tags.filter((t) => t.includes("/assets/js/"));
  check("the dashboard layout still loads first-party scripts", firstParty.length > 0,
    { found: firstParty.length });
  const blocking = firstParty
    .filter((t) => !/\sdefer\b/.test(t) && !/\sasync\b/.test(t))
    .map((t) => (t.match(/\/([A-Za-z0-9_-]+\.js)/) || [])[1]);
  check("no first-party dashboard script blocks the parser", blocking.length === 0,
    { blocking });
}

/* ---------------------------------------------------------------------------
 * The landing page's sample wallet must be arithmetic, not art direction.
 *
 * index.html's hero publishes five pillar values, a coverage figure and a gauge
 * with a score, a band word and an arc. The score was once 782, "tuned for an
 * excellent look", with no pillars shown — a number chosen because it looked
 * good, on a page whose headline promise is that we never invent one. A script
 * also used to count it up from 300, so a phone showed "300 Poor" until the
 * card was scrolled into view: the markup is now the only place it is written.
 *
 * So recompute the whole thing from the engine's own constants: the weighted
 * composite, the 300–850 mapping, the band, and coverageOf()'s weight sum.
 * Change a pillar value in the markup and this tells you what it now adds up
 * to, which is the only way the two can be edited together.
 * ------------------------------------------------------------------------- */
{
  const landing = read("index.html");
  const NAME_TO_KEY = {
    "Loan reliability": "loan_reliability",
    "Portfolio health": "portfolio_health",
    "Liquidity provision": "liquidity_provision",
    "Account age": "account_age",
    "Governance": "governance",
  };

  const items = [...landing.matchAll(/<li class="ds-pillar([^"]*)">([\s\S]*?)<\/li>/g)];
  check("the hero publishes one row per weighted pillar",
    items.length === Object.keys(PILLAR_WEIGHTS).length,
    { rows: items.length, weights: Object.keys(PILLAR_WEIGHTS).length });

  const pillars = {};
  for (const [, cls, body] of items) {
    const name = (body.match(/<\/span>\s*([A-Za-z ]+?)\s*(?:<|$)/) || [])[1];
    const value = Number((body.match(/ds-pillar__value">(\d+)</) || [])[1]);
    const key = NAME_TO_KEY[name];
    check(`hero pillar "${name}" is one the engine weights`, !!key, { name, value });
    if (key) pillars[key] = { value, real: !/\bis-estimated\b/.test(cls) };
  }

  // Every weighted pillar must appear, or the composite below silently
  // under-counts and still looks plausible.
  for (const key of Object.keys(PILLAR_WEIGHTS)) {
    check(`hero shows the ${key} pillar`, pillars[key] !== undefined, Object.keys(pillars));
  }

  if (Object.keys(pillars).length === Object.keys(PILLAR_WEIGHTS).length) {
    let hs = 0;
    for (const [key, weight] of Object.entries(PILLAR_WEIGHTS)) hs += weight * pillars[key].value;
    const expected = Math.max(300, Math.min(850, Math.round(300 + (hs / 100) * 550)));

    const target = Number((landing.match(/data-ds-gauge-value>([^<]*)</) || [])[1]);
    check("the gauge shows the score the hero's own pillars produce",
      target === expected, { target, expected, hs: Number(hs.toFixed(2)) });

    const band = bandForScore(expected);
    const word = (landing.match(/data-ds-gauge-grade>([^<]*)</) || [])[1];
    check(`the sample scores ${expected}, and the word under it is that band's name and nothing else`,
      BANDS.some((b) => b.key === band) && word === globalThis.DefiBands.forScore(expected).label, { band, word });

    const arc = (landing.match(/<circle[^>]*data-ds-gauge-arc[^>]*>/) || [""])[0];
    const [circle, rest] = ["dasharray", "dashoffset"].map((a) => Number((arc.match(new RegExp(`stroke-${a}="([\\d.]+)"`)) || [])[1]));
    check("the gauge arc is drawn as far as the score",
      Math.abs(rest - circle * (1 - (expected - 300) / 550)) < 0.01, { circle, rest });

    // Only the arc moves, in CSS. No script may write another number or word there.
    const scripts = [...landing.matchAll(/<script\b[^>]*\ssrc=[^>]*?\/([A-Za-z0-9_-]+\.js)/gi)].map((m) => m[1]);
    const writers = [...scripts.map((f) => read("assets/js/" + f)), ...[...landing.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script[^>]*>/gi)].map((m) => m[1])].filter((src) => /ds-gauge/i.test(src));
    check("no script on the home page touches the gauge", scripts.includes("landing.js") && writers.length === 0, scripts);
    const sweep = (read("assets/css/landing.css").match(/@keyframes ds-gauge-sweep \{ from \{ stroke-dashoffset: ([\d.]+); \} \}/) || [])[1];
    check("the arc sweeps up from an empty circle, and not under reduced motion",
      Number(sweep) === circle && /prefers-reduced-motion: reduce\) \{[^}]*\[data-ds-gauge-arc\] \{ animation: none !important; \}/.test(read("assets/css/landing.css")), sweep);

    // The strip under the gauge is the band table itself.
    const strip = [...landing.matchAll(/<span class="ds-gauge__band [^"]*">([^<]+)<br><em>(\d+)–(\d+)<\/em>/g)].map((m) => m.slice(1).join(" "));
    const table = globalThis.DefiBands.BANDS.map((b, i, all) => `${b.label} ${Math.max(b.floor, 300)} ${i ? all[i - 1].floor - 1 : 850}`).reverse();
    check("the band strip under the gauge matches the band table", strip.length === 4 && strip.join() === table.join(), { strip, table });

    const figures = [...landing.matchAll(/ds-figure__value">([^<]*)<\/span>\s*<span class="ds-figure__label">([^<]*)</g)].map((m) => m.slice(1).join(" "));
    check("the hero says that no sign-up is needed", figures.includes("0 Sign-ups needed"), figures);

    // coverageOf sums WEIGHTS, not pillars: four real pillars out of five is
    // 90% here, not 80%. The note says so in words, so pin the number.
    const coverage = Math.round(coverageOf(pillars) * 100);
    const stated = Number((landing.match(/Coverage:\s*<b>(\d+)% live data<\/b>/) || [])[1]);
    check("the hero's stated coverage is the weight sum, not the pillar count",
      stated === coverage, { stated, coverage, naiveCount: 80 });

    // An estimated pillar is held at the engine's neutral value. If the
    // markup ever shows an estimated pillar at anything else, the page is
    // claiming we estimated a specific number.
    for (const [key, p] of Object.entries(pillars)) {
      if (p.real) continue;
      check(`estimated pillar ${key} sits at the neutral 50`, p.value === 50, p);
    }
  }
}

/* ---------- footer promises nothing unshipped (#541) ----------
 * The footer rendered an entry with an empty link as "System Status soon",
 * while api.md said there is no status page. Every footer entry now needs a
 * link, the template has no "soon" branch, and the footer and api.md agree
 * on whether a status page exists.
 */
{
  const emptyLinks = [...footerData.matchAll(/-\s*name:\s*(.+)\n\s*(?:icon:.*\n\s*)?link:\s*(?:""|''|~|null)?\s*$/gm)].map((m) => m[1].trim());
  check("every _data/footer.yml entry has a link (no empty 'soon' entries)", emptyLinks.length === 0, emptyLinks);
  check("site-footer.html has no 'soon' placeholder", !/\bsoon\b/i.test(footerInc), null);
  const footerStatus = /-\s*name:\s*[^\n]*\bstatus\b/i.test(footerData);
  const apiNoStatus = /no separate status page/i.test(read("api.md"));
  check("footer and api.md agree on whether a status page exists", footerStatus !== apiNoStatus, { footerStatus, apiNoStatus });
  // The Trust center says "Unknown" about everything until the Worker reports status.
  const flagged = [...footerData.matchAll(/-\s*name:\s*(.+)\n\s*link:\s*(\S+)\n\s*flag:\s*(\S+)/g)].map((m) => m.slice(1).join(" "));
  check("the footer links the Trust center only behind public_status",
    flagged.join() === "Trust center /trust/ public_status" && (footerData.match(/\/trust\//g) || []).length === 1, flagged);
  const siteStatus = (config.match(/^public_status:\s*(\S+)/m) || [])[1];
  const workerStatus = [...read("wrangler.jsonc").matchAll(/^\s*"PUBLIC_STATUS_ENABLED"\s*:\s*"([^"]*)"/gm)].map((m) => String(m[1] === "true"));
  check("the committed site and Worker values of the public status switch are the same",
    (workerStatus.length ? workerStatus : ["false"]).every((v) => v === siteStatus), { siteStatus, workerStatus });
  const titles = [...footerInc.matchAll(/<h(\d)[^>]*>([^<]+)</g)].map((m) => `h${m[1]} ${m[2]}`);
  check("the footer has four link columns, each under a level 2 heading", titles.join() === "h2 Product,h2 Help,h2 For developers,h2 Legal", titles);
}

/* ---------- the same facts on the generated HTML (#79) ----------
 *
 * The checks above read templates. These read what the build serves: a
 * Liquid typo, a data file the build does not load, or a filter the Node
 * build renders differently from Jekyll would pass every source check and
 * still put a wrong fact in front of visitors.
 */
{
  const site = await builtSite();
  try {
    const pages = site.html();
    check("generated: the build produced the pages these checks read",
      pages.length > 50 && ["index.html", "methodology/index.html", "404.html"].every(site.exists), pages.length);

    const methodologyOut = site.read("methodology/index.html");
    const builtVersion = (methodologyOut.match(/currently\s+<code[^>]*>([0-9]{4}\.[0-9]{2})<\/code>/) || [])[1];
    check("generated: methodology states the current model version as SCORE_MODEL_VERSION",
      builtVersion === SCORE_MODEL_VERSION, { builtVersion, SCORE_MODEL_VERSION });

    // The scored-coverage pages (PROSE_PAGES above, rendered) and every
    // footer. Not the exposure scanner: /api/exposure really does scan
    // Ethereum, Arbitrum and Polygon only, and is pinned to that below.
    const STALE = /Ethereum,\s*Arbitrum,?\s*and\s*Polygon/i;
    const COVERAGE_PAGES = ["index.html", "methodology/index.html", "dashboard/score/index.html"];
    const staleOut = COVERAGE_PAGES.filter((f) => STALE.test(site.text(f)));
    check("generated: no scored-coverage page claims the stale three-chain coverage", staleOut.length === 0, staleOut);
    const exposureChains = Object.keys(JSON.parse(((read("worker/lib/etherscan-legacy.js").match(/^export const CHAIN_IDS = (\{[^}]*\})/m) || [])[1] || "{}")
      .replace(/(\w+):/g, '"$1":')));
    const scannerText = site.text("dashboard/scanner/index.html");
    const scannerClaims = [...scannerText.matchAll(/across Ethereum,\s*Arbitrum,?\s*and\s*Polygon|on Ethereum,\s*Arbitrum,?\s*and\s*Polygon/gi)].length;
    check("generated: the exposure scanner's chain list is the one /api/exposure scans (CHAIN_IDS in worker/lib/etherscan-legacy.js)",
      exposureChains.join() === "ethereum,arbitrum,polygon" ? scannerClaims > 0 : scannerClaims === 0, { exposureChains, scannerClaims });

    const unrendered = pages.filter((f) => /\{\{-?\s*(site|page|include|layout|content)\b|\{%-?\s*(if|for|include|assign|capture|unless)\b/.test(site.read(f)));
    check("generated: no page carries unrendered Liquid", unrendered.length === 0, unrendered.slice(0, 5));

    // Footer: tagline chains from config, review date from config, never the build time.
    const footerOf = (f) => { const h = site.read(f); const i = h.indexOf('<footer class="df-footer">'); return i < 0 ? null : h.slice(i, h.indexOf("</footer>", i)); };
    const withFooter = pages.filter((f) => footerOf(f) !== null);
    check("generated: the public layouts render the site footer", withFooter.length > 20 && ["index.html", "pricing/index.html", "dashboard/index.html"].every((f) => withFooter.includes(f)), withFooter.length);
    const placeholder = withFooter.filter((f) => footerOf(f).includes("%CHAINS%"));
    check("generated: no footer shows the literal %CHAINS% placeholder", placeholder.length === 0, placeholder.slice(0, 5));
    const missingChain = withFooter.filter((f) => {
      const tag = (footerOf(f).match(/<p class="df-footer__tagline">([\s\S]*?)<\/p>/) || [])[1] || "";
      return !tier1.every((n) => tag.includes(n));
    });
    check("generated: every footer tagline names every Tier-1 chain", missingChain.length === 0, missingChain.slice(0, 5));
    const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const reviewLabel = cfgReview ? `${MONTHS[Number(cfgReview.slice(5, 7)) - 1]} ${cfgReview.slice(0, 4)}` : null;
    const buildYear = BUILT_SITE_TIME.slice(0, 4);
    const badReview = withFooter.filter((f) => {
      const clause = (footerOf(f).match(/·\s*Last [^:·]+:\s*([^·<]+?)\s*·/) || [])[1];
      return clause !== reviewLabel;
    });
    check(`generated: every footer states the review date from _config.yml (${reviewLabel}), whatever the build time`,
      !!reviewLabel && !process.env.BUILT_SITE_DIR ? badReview.length === 0 && !reviewLabel.includes(buildYear) : badReview.length === 0,
      badReview.slice(0, 5));
    if (!process.env.BUILT_SITE_DIR) {
      const rendered = withFooter.filter((f) => !footerOf(f).includes(`Page rendered ${BUILT_SITE_TIME.slice(0, 10)} ${BUILT_SITE_TIME.slice(11, 16)} UTC`));
      check("generated: the build time appears only as the labelled render time", rendered.length === 0, rendered.slice(0, 5));
    }

    // One header. It marks the page that is open, or the section above it.
    const currentOf = (f) => { const h = site.read(f); const nav = h.slice(h.indexOf('<header class="ds-nav">'), h.indexOf("</header>")); return [...nav.matchAll(/<a href="([^"]+)" aria-current="(page|true)">/g)].map((m) => m[1] + (m[2] === "true" ? " above" : "")).join(); };
    const marks = { "index.html": "", "pricing/index.html": "/pricing/", "account/index.html": "/account/", "account/privacy/index.html": "/account/ above",
      "methodology/index.html": "/methodology/", "methodology/corrections/index.html": "/methodology/ above", "api/index.html": "", "badge/index.html": "" };
    const wrongMark = Object.entries(marks).filter(([f, want]) => currentOf(f) !== want).map(([f]) => [f, currentOf(f)]);
    check("generated: the public header marks the open section, and nothing elsewhere", wrongMark.length === 0, wrongMark);
    const noHelp = withFooter.filter((f) => !["/account/", "/dashboard/report-issue/", "/pricing/", "/badge/"].every((l) => footerOf(f).includes(`<a href="${l}">`)));
    check("generated: every footer links the account, the report form, pricing and the score badge", noHelp.length === 0, noHelp.slice(0, 5));

    // Landing page facts.
    const landingOut = site.read("index.html");
    check(`generated: the home page states ${CHAINS.length} chains supported`, landingOut.includes(`${CHAINS.length} chains supported`));
    const missingTier1 = tier1.filter((n) => !site.text("index.html").includes(n.split(" ")[0]));
    check("generated: the home page names every Tier-1 chain", missingTier1.length === 0, missingTier1);
    const missingRange = BAND_META.filter((b) => !landingOut.includes(`<em>${b.floor}–${b.ceil}</em>`)).map((b) => b.label);
    check("generated: the home page's band legend states every band range from the table", missingRange.length === 0, missingRange);
  } finally { site.cleanup(); }
}
/* ---------- #510: no claim that the platform runs code analysis ----------
 * Deployment-level code analysis (static analysis, fuzzing, symbolic
 * execution, formal verification): the owner decided option 2, evidence-only
 * use, on 2026-12-19 (docs/decisions/deployment-code-analysis.md). The
 * platform runs no analyser, so no published page may say it performs one.
 * Third parties' own services (the audit-firm directory) and findings cited
 * as evidence are descriptive and allowed. */
{
  const methods = "(?:static analysis|static analy[sz]er|fuzz(?:ing|er|es|ed)?|symbolic execution|formal(?:ly)? verif(?:y|ies|ied|ication))";
  const selfClaim = new RegExp(
    `\\b(?:we|our (?:platform|engine|scanner|pipeline|team)|DeFi Scoring|the platform)\\s+(?:also\\s+|now\\s+)?(?:run|runs|perform|performs|use|uses|apply|applies|conduct|conducts|ha[sv]e|offer|offers|provide|provides)\\s+(?:[a-z-]+\\s+){0,3}${methods}` +
    `|\\bour (?:own )?${methods}` +
    `|\\b(?:fuzzed|formally verified|statically analy[sz]ed) by (?:us|DeFi Scoring)\\b`, "i");
  const hits = [];
  for (const f of publishedFiles(root)) {
    if (f.startsWith("prototype/")) continue; // design R&D boards, simulated copy (#713)
    read(f).split("\n").forEach((line, i) => { if (selfClaim.test(line)) hits.push(`${f}:${i + 1}`); });
  }
  check("#510: no published page claims the platform runs static analysis, fuzzing, symbolic execution or formal verification", hits.length === 0, hits);
  check("#510: the self-claim pattern catches a claim and lets a third-party description and a negation through",
    selfClaim.test("We also run static analysis on every deployment.") && selfClaim.test("Our fuzzing harness covers each vault.") &&
    selfClaim.test("DeFi Scoring performs formal verification of lending contracts.") &&
    !selfClaim.test("Formal verification specialists. Used by Aave, Compound, Lido and others") &&
    !selfClaim.test("Program-analysis specialists offering bytecode decompilation and static analysis on top of manual review.") &&
    !selfClaim.test("it does not perform static analysis of contract logic."));
  check("#510: the methodology states that the protocol score does not perform static analysis",
    /does not perform static analysis of contract logic/.test(methodology));
  check("#510: the decision record names option 2 (evidence-only) with a date",
    /^\*\*Status:\*\* decided \d{4}-\d{2}-\d{2}/m.test(read("docs/decisions/deployment-code-analysis.md")) &&
    /\*\*Decision:\*\* option 2, evidence-only use/.test(read("docs/decisions/deployment-code-analysis.md")));
}

/* ---------- decision cards (#539, #542, #543, #544, #545) ----------
 * The decisions are the owner's. These checks keep the prepared records fit
 * to decide on: an outcome table the owner fills in, a revisit trigger, the
 * legal-review status where the issue asks for one (never left implicit), and
 * nothing personal or secret in a public file. */
{
  const CARDS = { "public-positioning": 539, "customer-discovery": 542, "live-config-verification": 543, "regulatory-perimeter": 544, "wallet-score-naming": 545 };
  for (const [name, issue] of Object.entries(CARDS)) {
    const t = read(`docs/decisions/${name}.md`);
    check(`decision card #${issue}: names its issue and has an owner-filled outcome table`,
      new RegExp(`\\(#${issue}\\)`).test(t.split("\n")[0]) && /^## Outcome \(owner fills in\)/m.test(t) && /\n\|[^\n]*\|\n\|[-| :]+\|\n/.test(t.slice(t.indexOf("## Outcome"))));
    check(`decision card #${issue}: carries no e-mail address, phone number or key-shaped string`,
      !/[\w.+-]+@[\w-]+\.[\w.]+/.test(t) && !/\+?\d[\d ()-]{9,}\d/.test(t.replace(/\b(?:15 U\.S\.C\.|20\d\d-\d\d-\d\d)[^|\n]*/g, "")) &&
      !/\b(?:sk|pk|rk)_(?:live|test)_\w+|\bAKIA[0-9A-Z]{16}\b|\bghp_\w{20,}/.test(t));
  }
  const rev = (n) => /revisit trigger/i.test(read(`docs/decisions/${n}.md`));
  check("decision cards #543 and #544 ask for a revisit trigger", rev("live-config-verification") && rev("regulatory-perimeter"));
  const legal = (n) => /not obtained|not commissioned/i.test(read(`docs/decisions/${n}.md`)) && /legal review/i.test(read(`docs/decisions/${n}.md`));
  check("decision cards #544 and #545 record the legal-review status explicitly (not obtained / not commissioned)", legal("regulatory-perimeter") && legal("wallet-score-naming"));
  // #543: the owner records outcomes, never the configuration itself.
  const live = read("docs/decisions/live-config-verification.md");
  const header = live.split("\n").find((l) => /^\|\s*#\s*\|\s*Item/.test(l)) || "";
  check("#543 checklist asks for outcomes only: no value, hostname, key, secret or ID column",
    /Outcome/.test(header) && !/\b(?:value|hostname|host|key|secret|token|id|price id|client id)\b/i.test(header.replace(/Issue if it differs/i, "")), header);
}

/* ---------- the risk profiles that usage reports may name ----------
 * The risk profiler sends the name of the selected profile. The Worker drops a
 * name it does not know and keeps the rest of the report, so nothing fails when
 * the two lists differ: the profile is only missing. */
{
  const offered = yaml.load(read("_data/risk_profiles.yml")).profiles.map((p) => p.name);
  check("every risk profile the site offers is accepted in a usage report, and only Moderate is kept from older pages",
    offered.length > 1 && JSON.stringify([...INTEL_RISK_PROFILES].sort()) === JSON.stringify([...offered, "Moderate"].sort()), { offered, INTEL_RISK_PROFILES });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
