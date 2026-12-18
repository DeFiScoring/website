// #523: browser-side scorers are inventoried, and an unlisted one fails.
//
// Checks:
//   - docs/data-contracts/browser-scorers.json lists exactly the scorer
//     sites, severity-label files and wallet-band-class files that
//     scripts/browser-scorers.mjs finds in assets/js, with the same cut-offs;
//   - every entry states scale, direction, quantity, output, model, state
//     and a proposed disposition;
//   - every band table the scan finds is listed in shared_tables with its
//     floors;
//   - the shared RWA table (rwa-grade-bands.js) equals its registry
//     parameters and, for every integer 300-850, the table the ten RWA
//     modules typed before #523, so consolidation moved no displayed grade,
//     tier or colour; no RWA module keeps a cut-off and every page that loads
//     one loads the shared table first;
//   - the wallet headline and onboarding read the shared wallet table, and
//     risk-scanner.js reads band and high_risk from /api/exposure;
//   - synthetic scripts fail the scan: an unlisted gradeFor, a severity
//     label in an unlisted file, a wallet band class in an unlisted file,
//     an unlisted band table, a changed cut-off and a stale entry.
//
// Open #523 counts (unregistered scorers, severity labels on another
// quantity, wallet band classes on another number) are printed as OPEN
// lines and pinned, so they can only go down together with the inventory.
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanSource, scanTree, inventoryProblems, functionSource } from "../scripts/browser-scorers.mjs";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { BANDS as WALLET_BANDS } from "../worker/lib/score.js";
import { band as protocolBand } from "../worker/lib/protocol-score.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
let pass = 0, total = 0;
function check(name, cond, detail) {
  total++;
  if (cond) pass++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}

const inv = JSON.parse(read("docs/data-contracts/browser-scorers.json"));
const scan = scanTree(root);

// ── inventory and scan agree ───────────────────────────────────────────────
{
  const problems = inventoryProblems(scan, inv);
  check("the scan finds scorer sites in assets/js", scan.sites.length > 0, scan.sites.length);
  check("inventory and scan agree: zero unlisted, zero stale, equal cut-offs", problems.length === 0, problems);
}

// ── entry shape ────────────────────────────────────────────────────────────
{
  const FIELDS = ["site", "cutoffs", "scale", "direction", "quantity", "output", "model", "state", "proposed"];
  const bad = inv.scorers.filter((s) => FIELDS.some((f) => s[f] == null || s[f] === "") || !(s.state in inv.states));
  check("every scorer entry states its scale, direction, quantity, output, model, state and proposed disposition", bad.length === 0, bad.map((s) => s.site));
  const sevBad = Object.entries(inv.severity_label_files).filter(([, v]) => !/^(risk_severity|conflict): /.test(v));
  check("every severity-label file is classed risk_severity or conflict", sevBad.length === 0, sevBad);
  const bandBad = Object.entries(inv.wallet_band_class_files).filter(([, v]) => !/^(wallet|conflict): /.test(v));
  check("every wallet-band-class file is classed wallet or conflict", bandBad.length === 0, bandBad);
}

// ── registered scorers and shared tables equal their registry parameters ──
const byId = new Map(LEGACY_MODELS.map((m) => [`${m.family.family_id}@${m.version}`, m]));
{
  const registered = inv.scorers.filter((s) => /^[a-z0-9-]+@[a-z0-9.-]+$/.test(s.model));
  for (const s of registered) {
    const m = byId.get(s.model);
    check(`${s.site}: ${s.model} is a LEGACY_MODELS entry`, !!m, s.model);
    if (!m) continue;
    check(`${s.site}: registry scale equals the stated scale`, `${m.params.scale.min}-${m.params.scale.max}` === s.scale, [m.params.scale, s.scale]);
    check(`${s.site}: registry direction equals the stated direction`, m.params.direction === s.direction, [m.params.direction, s.direction]);
    if (s.registry_param) {
      check(`${s.site}: cut-offs equal registry ${s.registry_param}`, JSON.stringify(m.params[s.registry_param]) === JSON.stringify(s.cutoffs), [m.params[s.registry_param], s.cutoffs]);
    }
  }
  const FIELDS = ["floors", "scale", "direction", "quantity", "model", "parity_test"];
  const bad = Object.entries(inv.shared_tables).filter(([, t]) => FIELDS.some((f) => t[f] == null || t[f] === ""));
  check("every shared table states its floors, scale, direction, quantity, model and parity test", bad.length === 0, bad.map(([f]) => f));
}

// ── the shared RWA grade and tier table ────────────────────────────────────
const G = (() => { const ctx = {}; vm.runInNewContext(read("assets/js/rwa-grade-bands.js"), ctx); return ctx.DefiRwaGrades; })();
{
  const entry = inv.shared_tables["assets/js/rwa-grade-bands.js"];
  const m = byId.get(entry.model);
  check("rwa-grade-bands.js loads and exposes gradeOf, tierOf, tierIndex and colorOf",
    G && ["gradeOf", "tierOf", "tierIndex", "colorOf"].every((k) => typeof G[k] === "function"));
  check(`rwa-grade-bands.js: ${entry.model} is a LEGACY_MODELS entry`, !!m, entry.model);
  check("rwa-grade-bands.js TIER_FLOORS equal the registry tier_floors",
    m && JSON.stringify(G.TIER_FLOORS) === JSON.stringify(m.params[entry.registry_param]), [G.TIER_FLOORS, m && m.params.tier_floors]);
  check("rwa-grade-bands.js scale and direction equal the registry",
    m && G.MIN === m.params.scale.min && G.MAX === m.params.scale.max && m.params.direction === entry.direction, [G.MIN, G.MAX, m && m.params.scale]);
  check("rwa-grade-bands.js GRADE_FLOORS equal the inventory floors",
    JSON.stringify(G.GRADE_FLOORS) === JSON.stringify(entry.floors), [G.GRADE_FLOORS, entry.floors]);

  // The table every RWA module typed before #523 (rwa-asset-score.js at
  // cabd152a). Written out once here as the fixture the consolidation must
  // not move; it is not used by any module.
  const before = {
    grade: (s) => s >= 800 ? "A+" : s >= 750 ? "A" : s >= 700 ? "A-" : s >= 650 ? "B" : s >= 600 ? "B-" : s >= 550 ? "C" : s >= 500 ? "C-" : "D",
    tier: (s) => s >= 750 ? "Low Risk" : s >= 650 ? "Moderate Risk" : s >= 550 ? "Elevated Risk" : "High Risk",
    color: (s, p) => s >= 750 ? p[0] : s >= 650 ? p[1] : s >= 550 ? p[2] : p[3],
  };
  const P = ["#a", "#b", "#c", "#d"];
  const diff = [];
  for (let x = 250; x <= 900; x++) {
    if (G.gradeOf(x) !== before.grade(x) || G.tierOf(x) !== before.tier(x) || G.colorOf(x, P) !== before.color(x, P)) diff.push(x);
  }
  check("rwa-grade-bands.js equals the pre-#523 grade, tier and colour table for every integer 250-900", diff.length === 0, diff.slice(0, 10));

  // Every module that graded before #523 now calls the shared table and
  // keeps no cut-off of its own.
  const RWA = ["custody-por", "issuer-due-diligence", "legal-compliance", "liquidity-redemption", "oracle-integrity",
    "portfolio-rwa-exposure", "rwa-chatbot", "rwa-report-snapshot", "yield-risk-adjusted", "rwa-asset-score"];
  for (const f of RWA) {
    const file = `assets/js/${f}.js`;
    const src = read(file);
    const sites = scan.sites.filter((s) => s.file === file);
    check(`${file} grades through DefiRwaGrades and holds no score cut-off`, src.includes("globalThis.DefiRwaGrades.") && sites.length === 0, sites.map((s) => s.site));
  }
  // Colours stay per module (each page's accent); the four-colour palettes
  // each module passes are the colours its private color() returned.
  const PALETTES = {
    "custody-por": ["#2bd4a4", "#22d3ee", "#f5b042", "#fc6464"],
    "liquidity-redemption": ["#2bd4a4", "#22d3ee", "#f5b042", "#fc6464"],
    "oracle-integrity": ["#2bd4a4", "#8a5cff", "#f5b042", "#fc6464"],
    "issuer-due-diligence": ["#2bd4a4", "#5b8cff", "#f5b042", "#fc6464"],
    "legal-compliance": ["#2bd4a4", "#5b8cff", "#f5b042", "#fc6464"],
    "portfolio-rwa-exposure": ["#2bd4a4", "#5b8cff", "#f5b042", "#fc6464"],
    "yield-risk-adjusted": ["#2bd4a4", "#5b8cff", "#f5b042", "#fc6464"],
    "rwa-asset-score": ["#2bd4a4", "#5b8cff", "#f5b042", "#fc6464"],
  };
  for (const [f, pal] of Object.entries(PALETTES)) {
    check(`${f}.js passes its own four colours to colorOf`, read(`assets/js/${f}.js`).includes(`colorOf(score, ${JSON.stringify(pal).replace(/,/g, ", ")})`), pal);
  }
  // Every page that loads a grading module loads the shared table before it.
  const pages = fs.readdirSync(path.join(root, "dashboard")).filter((n) => n.endsWith(".html")).map((n) => `dashboard/${n}`);
  const late = [];
  let loading = 0;
  for (const page of pages) {
    const html = read(page);
    const first = Math.min(...RWA.map((f) => html.indexOf(`/assets/js/${f}.js`)).filter((i) => i >= 0));
    if (!isFinite(first)) continue;
    loading++;
    const shared = html.indexOf("/assets/js/rwa-grade-bands.js");
    if (shared < 0 || shared > first) late.push(page);
  }
  check("every dashboard page that loads an RWA grading module loads rwa-grade-bands.js before it", loading > 0 && late.length === 0, { loading, late });
}

// ── wallet and protocol cut-offs come from the shared tables or the API ───
{
  const ctx = {}; vm.runInNewContext(read("assets/js/score-bands.js"), ctx);
  const B = ctx.DefiBands;
  check("score-bands.js top band is the Worker Excellent floor", B && B.BANDS[0].key === WALLET_BANDS[0].key && B.BANDS[0].floor === WALLET_BANDS[0].floor, B && B.BANDS[0]);
  const src = functionSource(read("assets/js/dashboard-home.js"), "headline");
  const headline = src && new Function("B", `${src}; return headline;`)(B);
  // The copy dashboard-home.js typed before #523, as the fixture.
  const before = (v) => v >= 720 ? (v - 720) + " points clear of the Excellent threshold." : (720 - v) + " points from Excellent (720).";
  const diff = [];
  if (headline) for (let x = 300; x <= 850; x++) if (headline(x) !== before(x)) diff.push(x);
  check("dashboard-home.js headline reads the Excellent floor from DefiBands and says what it said for every integer 300-850", !!headline && diff.length === 0, diff.slice(0, 10));
  // dashboard-score.js drawSummary typed 720 as a distance (`720 - score`),
  // which the comparison pattern alone did not see; the scan now does.
  const ds = functionSource(read("assets/js/dashboard-score.js"), "drawSummary");
  const dsDiff = [];
  if (ds) {
    const mk = () => ({ textContent: "" });
    for (let x = 300; x <= 850; x++) {
      const els = { "score-headline": mk() };
      new Function("el", "B", `${ds}; return drawSummary;`)((id) => els[id] || null, B)({ scored: true, score: x }, B.forScore(x));
      if (els["score-headline"].textContent !== before(x)) dsDiff.push(x);
    }
  }
  check("dashboard-score.js headline reads the Excellent floor from DefiBands and says what it said for every integer 300-850",
    !!ds && dsDiff.length === 0 && scan.sites.every((s) => s.file !== "assets/js/dashboard-score.js"), dsDiff.slice(0, 10));
  const diffScan = scanSource("assets/js/x.js", "function f(score) {\n  return (720 - score) + ' to go';\n}\nfunction g(s) {\n  return s.score - 660;\n}\n");
  check("a typed distance from a score (720 - score, score - 660) is a scorer site", diffScan.sites.length === 2 && diffScan.sites.every((s) => s.cutoffs.length === 1), diffScan.sites);
  const onb = read("assets/js/onboarding.js");
  check("onboarding.js no longer says 'ahead of most wallets' (no measured basis)", !/ahead of most wallets/i.test(onb));
  check("onboarding.js reads the band from DefiBands, not a typed cut-off",
    /window\.DefiBands/.test(onb) && scan.sites.every((s) => s.file !== "assets/js/onboarding.js"), scan.sites.filter((s) => s.file === "assets/js/onboarding.js"));
  const rs = read("assets/js/risk-scanner.js");
  check("risk-scanner.js reads band and high_risk from /api/exposure and types no cut-off",
    /e\.high_risk === true/.test(rs) && /e\.band/.test(rs) && scan.sites.every((s) => s.file !== "assets/js/risk-scanner.js"), scan.sites.filter((s) => s.file === "assets/js/risk-scanner.js"));
  check("the Worker exposure band is protocol-score.js band() (80/50 unchanged)",
    protocolBand(80) === "green" && protocolBand(79) === "yellow" && protocolBand(50) === "yellow" && protocolBand(49) === "red");
  check("worker/index.js sets high_risk on each exposure from the Worker's own cut-off",
    /high_risk:\s*typeof sc\.score === "number" && sc\.score < 60/.test(read("worker/index.js")));
}

// ── synthetic scripts fail the scan ────────────────────────────────────────
{
  const merged = (extra) => {
    const s = scanSource(extra.file, extra.text);
    return { sites: [...scan.sites, ...s.sites], severity: [...scan.severity, ...s.severity], bandClass: [...scan.bandClass, ...s.bandClass], tables: [...scan.tables, ...s.tables] };
  };
  const unlisted = inventoryProblems(merged({ file: "assets/js/new-module.js", text: "function gradeFor(score) {\n  return score >= 700 ? 'A' : 'B';\n}\n" }), inv);
  check("an unlisted gradeFor fails", unlisted.some((p) => p.startsWith("unlisted scorer assets/js/new-module.js#gradeFor")), unlisted);
  const sev = inventoryProblems(merged({ file: "assets/js/new-module.js", text: "const label = safety >= 80 ? 'Low Risk' : 'High risk';\n" }), inv);
  check("a severity label in an unlisted file fails", sev.some((p) => p === "unlisted severity label use in assets/js/new-module.js"), sev);
  const band = inventoryProblems(merged({ file: "assets/js/new-module.js", text: "el.className = 'defi-band--Good';\n" }), inv);
  check("a wallet band class in an unlisted file fails", band.some((p) => p === "unlisted wallet band class use in assets/js/new-module.js"), band);
  const changed = scan.sites.map((s) => s.site === "assets/js/ai-auditor.js#bandFor" ? { ...s, cutoffs: [79, 50] } : s);
  const ch = inventoryProblems({ ...scan, sites: changed }, inv);
  check("a changed cut-off fails", ch.some((p) => p.startsWith("cut-offs differ for assets/js/ai-auditor.js#bandFor")), ch);
  const stale = inventoryProblems({ ...scan, sites: scan.sites.filter((s) => s.site !== "assets/js/profiler.js#localSummary") }, inv);
  check("a removed scorer leaves a stale entry that fails", stale.some((p) => p.startsWith("stale inventory entry assets/js/profiler.js#localSummary")), stale);
  const table = inventoryProblems(merged({ file: "assets/js/new-module.js", text: "var ROWS = [{ grade: 'A', floor: 700 }, { grade: 'B', floor: 300 }];\n" }), inv);
  check("an unlisted band table fails", table.some((p) => p.startsWith("unlisted band table in assets/js/new-module.js")), table);
  const moved = inventoryProblems({ ...scan, tables: scan.tables.map((t) => t.file === "assets/js/rwa-grade-bands.js" ? { ...t, floors: [800, 740, 700, 650, 600, 550, 500] } : t) }, inv);
  check("a changed shared-table floor fails", moved.some((p) => p.startsWith("floors differ for table assets/js/rwa-grade-bands.js")), moved);
  const comment = scanSource("assets/js/x.js", "// score >= 700 is Low Risk\n * score < 60\nconst a = 1;\n");
  check("comment lines are not scorers or labels", comment.sites.length === 0 && comment.severity.length === 0, comment);
  const arrow = scanSource("assets/js/x.js", "const tier = (score) =>\n  score >= 750 ? 'x' : 'y';\n");
  check("an arrow-function scorer is keyed by its name", arrow.sites.length === 1 && arrow.sites[0].function === "tier", arrow.sites);
}

// ── scale maps and composites (S21) ────────────────────────────────────────
// A linear remap between scoring scales, or an inline weighted composite, is
// a model even when it types no cut-off. Each must be listed; an unregistered
// one is pinned open below until the owner decides its disposition.
{
  const withExtra = (extra) => {
    const s = scanSource(extra.file, extra.text);
    return { ...scan, scaleMaps: [...scan.scaleMaps, ...s.scaleMaps], composites: [...scan.composites, ...s.composites] };
  };
  check("the scan finds the dashboard ledger remap and the preliminary browser score",
    scan.scaleMaps.some((m) => m.site === "assets/js/dashboard-score.js#drawLedger") &&
    scan.scaleMaps.some((m) => m.site === "assets/js/defi-onchain.js#preliminaryScore") &&
    scan.composites.some((c) => c.site === "assets/js/defi-onchain.js#preliminaryScore"),
    { maps: scan.scaleMaps.map((m) => m.site), composites: scan.composites.map((c) => c.site) });

  const fwd = inventoryProblems(withExtra({ file: "assets/js/new-module.js", text: "function toWallet(p) {\n  return Math.round(300 + (p / 100) * 550);\n}\n" }), inv);
  check("an unlisted 0-100 → 300-850 remap fails", fwd.some((p) => p === "unlisted scale map assets/js/new-module.js#toWallet (0-100>300-850)"), fwd);
  const back = inventoryProblems(withExtra({ file: "assets/js/new-module.js", text: "function pct(score) {\n  return (score - 300) / 550;\n}\n" }), inv);
  check("an unlisted 300-850 → 0-1 remap on a score fails", back.some((p) => p === "unlisted scale map assets/js/new-module.js#pct (300-850>0-1)"), back);
  const notScore = scanSource("assets/js/x.js", "function radius(r) {\n  return (r - 50) / 50;\n}\nfunction hhiPts(hhi) {\n  return (hhi - 5000) / 50;\n}\n");
  check("an inverse remap on a non-score identifier is not a scale map", notScore.scaleMaps.length === 0, notScore.scaleMaps);
  const comp = inventoryProblems(withExtra({ file: "assets/js/new-module.js", text: "function mix(a, b, c) {\n  return a * 0.5 + b * 0.3 + c * 0.2;\n}\n" }), inv);
  check("an unlisted three-term weighted composite fails", comp.some((p) => p.startsWith("unlisted composite assets/js/new-module.js#mix")), comp);
  const two = scanSource("assets/js/x.js", "function lerp(a, b) {\n  return a * 0.5 + b * 0.5;\n}\n");
  check("a two-term blend is not a composite", two.composites.length === 0, two.composites);
  const reweighted = inventoryProblems({ ...scan, composites: scan.composites.map((c) => c.site.endsWith("#preliminaryScore") ? { ...c, weights: [[0.3, 0.15, 0.15, 0.15, 0.15, 0.1], c.weights[1]] } : c) }, inv);
  check("a changed composite weight fails", reweighted.some((p) => p === "composite weights differ for assets/js/defi-onchain.js#preliminaryScore"), reweighted);
  const remapped = inventoryProblems({ ...scan, scaleMaps: scan.scaleMaps.map((m) => m.site.endsWith("#drawLedger") ? { ...m, maps: [{ from: [0, 100], to: [300, 900] }] } : m) }, inv);
  check("a changed remap range fails", remapped.some((p) => p.startsWith("scale maps differ for assets/js/dashboard-score.js#drawLedger")), remapped);
  const gone = inventoryProblems({ ...scan, scaleMaps: [], composites: [] }, inv);
  check("removing the remaps and composite leaves stale entries that fail",
    gone.includes("stale scale_maps entry assets/js/defi-onchain.js#preliminaryScore") && gone.includes("stale composites entry assets/js/defi-onchain.js#preliminaryScore"), gone);

  const FIELDS = ["site", "model", "state", "note"];
  const badMaps = inv.scale_maps.filter((m) => FIELDS.some((f) => !m[f]) || !(m.state in inv.states) || !m.maps?.length);
  const badComp = inv.composites.filter((c) => FIELDS.some((f) => !c[f]) || !(c.state in inv.states) || !c.weights?.length);
  check("every scale map and composite entry states model, state and note with a known state", badMaps.length + badComp.length === 0, { badMaps, badComp });
  const unreg = [...inv.scale_maps, ...inv.composites].filter((e) => e.state === "unregistered" && !e.proposed);
  check("every unregistered scale map or composite carries a proposed disposition", unreg.length === 0, unreg.map((e) => e.site));

  // Independent recomputation: weights are read from the module's text, not
  // from the inventory, and the factor list is the one the module returns.
  const dfo = read("assets/js/defi-onchain.js");
  const fn = functionSource(dfo, "preliminaryScore") || "";
  const shown = [...fn.matchAll(/weight:\s*(\d+),/g)].map((m) => Number(m[1])).filter((w) => w > 0);
  const computed = scan.composites.find((c) => c.site.endsWith("defi-onchain.js#preliminaryScore")).weights.flat().map((w) => Math.round(w * 100));
  check("the factor weights the module displays equal the weights its arithmetic applies (display = computation)",
    JSON.stringify(shown) === JSON.stringify(computed), { shown, computed });
  check("the preliminary score is labelled with the wallet band table (the clash the decision card records)",
    /window\.DefiBands\.labelFor\(score\)/.test(fn), null);
  const reg = LEGACY_MODELS.find((m) => m.family.family_id === "wallet-credit");
  const regWeights = Object.values(reg.params.pillar_weights).sort().join(",");
  check("neither preliminary weight set is the registered wallet-credit pillar weight set",
    inv.composites[0].weights.every((w) => [...w].sort().join(",") !== regWeights), { regWeights });
}

// ── open acceptance (#523 "count 0"), pinned ───────────────────────────────
{
  const count = (state) => inv.scorers.filter((s) => s.state === state).length;
  const open = {
    private_copy: count("private_copy"),
    typed_cutoff: count("typed_cutoff"),
    unregistered: count("unregistered"),
    severity_conflict_files: Object.values(inv.severity_label_files).filter((v) => v.startsWith("conflict")).length,
    band_class_conflict_files: Object.values(inv.wallet_band_class_files).filter((v) => v.startsWith("conflict")).length,
    unregistered_scale_maps: inv.scale_maps.filter((m) => m.state === "unregistered").length,
    unregistered_composites: inv.composites.filter((c) => c.state === "unregistered").length,
  };
  for (const [k, v] of Object.entries(open)) console.log(`OPEN  #523 ${k}: ${v} (acceptance asks for 0)`);
  // #523 consolidation: private_copy 25 -> 0, typed_cutoff 4 -> 0,
  // severity_conflict_files 14 -> 8 (seven modules no longer carry the tier
  // words; the shared table does).
  // S21: defi-onchain.js#preliminaryScore adds one unregistered scale map and
  // one unregistered composite (found by the new scan, not new code).
  const PINNED = { private_copy: 0, typed_cutoff: 0, unregistered: 3, severity_conflict_files: 8, band_class_conflict_files: 1, unregistered_scale_maps: 1, unregistered_composites: 1 };
  const grew = Object.keys(PINNED).filter((k) => open[k] > PINNED[k]);
  check("no open count grew past its pinned value (lower the pin when one falls)", grew.length === 0, { open, PINNED });
  const fell = Object.keys(PINNED).filter((k) => open[k] < PINNED[k]);
  check("no open count fell without lowering its pin", fell.length === 0, { open, PINNED });
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
