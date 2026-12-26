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
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";
import { scanSource, scanTree, inventoryProblems, functionSource } from "../scripts/browser-scorers.mjs";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { BANDS as WALLET_BANDS } from "../worker/lib/score.js";
import { band as protocolBand } from "../worker/lib/protocol-score.js";
import { YIELD_TOKENS, COMPOUND_V3_MARKETS } from "../worker/lib/defi-protocols.js";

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
  check("worker/handlers/exposure.js sets high_risk on each exposure from the Worker's own cut-off",
    /high_risk:\s*typeof sc\.score === "number" && sc\.score < 60/.test(read("worker/handlers/exposure.js")));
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
  const stale = inventoryProblems({ ...scan, sites: scan.sites.filter((s) => s.site !== "assets/js/ai-auditor.js#bandFor") }, inv);
  check("a removed scorer leaves a stale entry that fails", stale.some((p) => p.startsWith("stale inventory entry assets/js/ai-auditor.js#bandFor")), stale);
  const table = inventoryProblems(merged({ file: "assets/js/new-module.js", text: "var ROWS = [{ grade: 'A', floor: 700 }, { grade: 'B', floor: 300 }];\n" }), inv);
  check("an unlisted band table fails", table.some((p) => p.startsWith("unlisted band table in assets/js/new-module.js")), table);
  const moved = inventoryProblems({ ...scan, tables: scan.tables.map((t) => t.file === "assets/js/rwa-grade-bands.js" ? { ...t, floors: [800, 740, 700, 650, 600, 550, 500] } : t) }, inv);
  check("a changed shared-table floor fails", moved.some((p) => p.startsWith("floors differ for table assets/js/rwa-grade-bands.js")), moved);
  const comment = scanSource("assets/js/x.js", "// score >= 700 is Low Risk\n/**\n * score < 60\n */\nconst a = 1; /* score >= 9 High risk */\n");
  check("comments are not scorers or labels: line, block, JSDoc and trailing block", comment.sites.length === 0 && comment.severity.length === 0, comment);
  const lead = scanSource("assets/js/x.js", "function gradeFor(score) {\n  /* rationale */ return score >= 700 ? 'A' : 'B';\n}\n");
  check("code after a leading block comment on the same line is scanned", lead.sites.length === 1 && lead.sites[0].function === "gradeFor" && lead.sites[0].cutoffs[0] === 700, lead.sites);
  const leadUnlisted = inventoryProblems(merged({ file: "assets/js/new-module.js", text: "function gradeFor(score) {\n  /* rationale */ return score >= 700 ? 'A' : 'B';\n}\n" }), inv);
  check("a scorer after a leading block comment is reported unlisted", leadUnlisted.some((p) => p.startsWith("unlisted scorer assets/js/new-module.js#gradeFor")), leadUnlisted);
  const multi = scanSource("assets/js/x.js", "function tierFor(score) {\n  /* starts here\n     score >= 1 inside */ return score >= 750 ? 'x' : 'y';\n}\n");
  check("a multi-line block comment hides only its own text", multi.sites.length === 1 && JSON.stringify(multi.sites[0].cutoffs) === "[750]", multi.sites);
  const url = scanSource("assets/js/x.js", "const u = 'https://example.test'; if (score >= 640) go();\n");
  check("a // inside a string does not hide the rest of the line", url.sites.length === 1 && url.sites[0].cutoffs[0] === 640, url.sites);
  // Forms the scan used to miss (#523).
  const cut = (src) => scanSource("assets/js/x.js", src);
  const sites = { "a grade function with another argument name": "function gradeFor(n) {\n  if (n >= 750) return 'A';\n  return 'D';\n}\n", "the literal first": "function pick(score) {\n  return 750 <= score ? 'A' : 'B';\n}\n",
    "both at once": "const riskTier = (v) => 750 < v ? 'x' : 'y';\n" };
  for (const [name, src] of Object.entries(sites)) check(`the scan finds ${name}`, cut(src).sites.length === 1 && cut(src).sites[0].cutoffs[0] === 750, cut(src).sites);
  const tables = { "pairs of a cut-off and a band": "const T = [[750, 'Low'], [650, 'Moderate risk']];\n", "pairs on separate lines": "const T = [\n  [750, 'A+'],\n  [650, 'BBB'],\n];\n", "rows with min and grade": "const T = [{ min: 750, grade: 'A' }, { min: 650, grade: 'B' }];\n" };
  for (const [name, src] of Object.entries(tables)) check(`the scan finds a table of ${name}`, JSON.stringify(cut(src).tables[0]?.floors) === "[750,650]", cut(src).tables);
  check("a list of chain ids, a single pair and a length check are not scorers", cut("const C = [[1, 'Ethereum'], [10, 'Optimism']];\nconst one = [5, 'high'];\nfunction tierOf(rows) {\n  return rows.length > 1;\n}\n").tables.length === 0
    && cut("function tierOf(rows) {\n  return rows.length > 1;\n}\n").sites.length === 0);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scorers-"));
  try {
    fs.mkdirSync(path.join(tmp, "assets/js/pro/deep"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "assets/js/pro/deep/new.js"), "function gradeFor(n) {\n  return n >= 750;\n}\n");
    check("files in folders under assets/js are scanned", scanTree(tmp).sites.map((s) => s.site).join() === "assets/js/pro/deep/new.js#gradeFor", scanTree(tmp).sites);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  check("the quantity contract links the inventory", read("docs/data-contracts/quantities.md").includes("](browser-scorers.json)"));
  const arrow = scanSource("assets/js/x.js", "const tier = (score) =>\n  score >= 750 ? 'x' : 'y';\n");
  check("an arrow-function scorer is keyed by its name", arrow.sites.length === 1 && arrow.sites[0].function === "tier", arrow.sites);
}

// ── scale maps and composites (S21) ────────────────────────────────────────
// A linear remap between scoring scales, or an inline weighted composite, is
// a model even when it types no cut-off. Each must be listed. The one
// unregistered case the scan found (defi-onchain.js#preliminaryScore) was
// removed on the owner's decision of 2026-12-18; nothing is pinned open.
{
  const withExtra = (extra, base = scan) => {
    const s = scanSource(extra.file, extra.text);
    return { ...base, scaleMaps: [...base.scaleMaps, ...s.scaleMaps], composites: [...base.composites, ...s.composites] };
  };
  check("the scan finds the dashboard ledger remap (the registered wallet-credit display)",
    scan.scaleMaps.some((m) => m.site === "assets/js/dashboard-score.js#drawLedger"), scan.scaleMaps.map((m) => m.site));
  check("the scan finds no browser composite and no remap in defi-onchain.js",
    scan.composites.length === 0 && scan.scaleMaps.every((m) => m.file !== "assets/js/defi-onchain.js"), { maps: scan.scaleMaps, composites: scan.composites });

  const fwd = inventoryProblems(withExtra({ file: "assets/js/new-module.js", text: "function toWallet(p) {\n  return Math.round(300 + (p / 100) * 550);\n}\n" }), inv);
  check("an unlisted 0-100 → 300-850 remap fails", fwd.some((p) => p === "unlisted scale map assets/js/new-module.js#toWallet (0-100>300-850)"), fwd);
  const back = inventoryProblems(withExtra({ file: "assets/js/new-module.js", text: "function pct(score) {\n  return (score - 300) / 550;\n}\n" }), inv);
  check("an unlisted 300-850 → 0-1 remap on a score fails", back.some((p) => p === "unlisted scale map assets/js/new-module.js#pct (300-850>0-1)"), back);
  const notScore = scanSource("assets/js/x.js", "function radius(r) {\n  return (r - 50) / 50;\n}\nfunction hhiPts(hhi) {\n  return (hhi - 5000) / 50;\n}\n");
  check("an inverse remap on a non-score identifier is not a scale map", notScore.scaleMaps.length === 0, notScore.scaleMaps);
  const MIX = { file: "assets/js/new-module.js", text: "function mix(a, b, c) {\n  return a * 0.5 + b * 0.3 + c * 0.2;\n}\n" };
  const comp = inventoryProblems(withExtra(MIX), inv);
  check("an unlisted three-term weighted composite fails", comp.some((p) => p.startsWith("unlisted composite assets/js/new-module.js#mix")), comp);
  const two = scanSource("assets/js/x.js", "function lerp(a, b) {\n  return a * 0.5 + b * 0.5;\n}\n");
  check("a two-term blend is not a composite", two.composites.length === 0, two.composites);
  const invMix = { ...inv, composites: [{ site: "assets/js/new-module.js#mix", weights: [[0.5, 0.3, 0.2]], model: "none", state: "unregistered", note: "fixture", proposed: "fixture" }] };
  check("a listed composite with equal weights agrees", inventoryProblems(withExtra(MIX), invMix).length === 0, inventoryProblems(withExtra(MIX), invMix));
  const reweighted = inventoryProblems(withExtra({ ...MIX, text: MIX.text.replace("0.5", "0.6") }), invMix);
  check("a changed composite weight fails", reweighted.includes("composite weights differ for assets/js/new-module.js#mix"), reweighted);
  const remapped = inventoryProblems({ ...scan, scaleMaps: scan.scaleMaps.map((m) => m.site.endsWith("#drawLedger") ? { ...m, maps: [{ from: [0, 100], to: [300, 900] }] } : m) }, inv);
  check("a changed remap range fails", remapped.some((p) => p.startsWith("scale maps differ for assets/js/dashboard-score.js#drawLedger")), remapped);
  check("a listed composite the scan no longer finds is stale", inventoryProblems(scan, invMix).includes("stale composites entry assets/js/new-module.js#mix"));
  const gone = inventoryProblems({ ...scan, scaleMaps: [] }, inv);
  check("removing the ledger remap leaves a stale entry that fails", gone.includes("stale scale_maps entry assets/js/dashboard-score.js#drawLedger"), gone);

  const FIELDS = ["site", "model", "state", "note"];
  const badMaps = inv.scale_maps.filter((m) => FIELDS.some((f) => !m[f]) || !(m.state in inv.states) || !m.maps?.length);
  const badComp = inv.composites.filter((c) => FIELDS.some((f) => !c[f]) || !(c.state in inv.states) || !c.weights?.length);
  check("every scale map and composite entry states model, state and note with a known state", badMaps.length + badComp.length === 0, { badMaps, badComp });
  check("the removal of the preliminary browser score is recorded", inv.removed_by_523.some((r) => r.site === "assets/js/defi-onchain.js#preliminaryScore" && /unavailable/.test(r.now)));
}

// ── the dashboard shows no number when the scoring service is down (S21) ──
// Owner decision 2026-12-18 (Option B): run the real scripts with
// /api/wallet-score failing (503, and a network error) and read what
// DefiAPI.getScore hands every renderer.
{
  const wallet = "0x1111111111111111111111111111111111111111";
  for (const mode of ["http_503", "network_error"]) {
    const box = { console: { warn() {}, log() {}, info() {}, error() {} }, URL, Date, Math, JSON, Promise, Error, Array, Object, String, Number, setTimeout, clearTimeout, encodeURIComponent };
    box.window = box;
    box.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    box.document = { addEventListener() {}, dispatchEvent: () => true, getElementById: () => null, querySelectorAll: () => [], readyState: "complete" };
    box.addEventListener = () => {};
    box.dispatchEvent = () => {};
    box.CustomEvent = class { constructor(t, o) { this.type = t; this.detail = o?.detail; } };
    const calls = [];
    box.fetch = async (u) => {
      calls.push(String(u));
      if (mode === "network_error") throw new Error("network down");
      return { ok: false, status: 503, json: async () => ({ success: false }) };
    };
    for (const f of ["assets/js/score-bands.js", "assets/js/defi-onchain.js", "assets/js/dashboard.js"]) vm.runInNewContext(read(f), box);
    const s = await box.DefiAPI.getScore(wallet);
    check(`${mode}: getScore returns no number, marked unavailable with reason sources_unavailable`,
      s.score === null && s.scored === false && s.unavailable === true && s.reason === "sources_unavailable", s);
    check(`${mode}: no factor, band or model is invented, and it is not labelled preliminary`,
      Array.isArray(s.factors) && s.factors.length === 0 && s.model === null && s.preliminary === false && !/excellent|good|fair|poor/i.test(s.band), s);
    check(`${mode}: the explanation says it is not an empty wallet`, /not an empty wallet/.test(s.explanation) && s.notice === s.explanation, s.explanation);
    check(`${mode}: only /api/wallet-score is called — no browser RPC reads to build a substitute`,
      calls.length === 1 && calls[0].startsWith("/api/wallet-score?wallet="), calls);
    check(`${mode}: DefiOnchain exposes no scoring function`, typeof box.DefiOnchain.preliminaryScore === "undefined" && typeof box.DefiOnchain.getWalletSnapshot === "function");
  }
  const home = read("assets/js/dashboard-home.js");
  check("the overview renders unavailable as 'not a zero' rather than a band",
    /score\.unavailable\s*\n?\s*\? "Score unavailable — our sources did not answer\. This is not a zero\."/.test(home));
}

// The unregistered alignment diagnostic must not turn missing evidence
// into a 50/100 score or make an AI request from a fabricated distribution.
{
  let requests = 0, ended = false;
  const box = { window: { DEFI_PROTOCOL_CLASSES: { Aave: "defi" }, DefiAuth: { isSessionExpired: () => ended } },
    fetch: async () => { requests++; return { ok: false, status: 503 }; }, console: { warn() {} } };
  vm.runInNewContext(read("assets/js/profiler.js"), box);
  const target = { name: "Synthetic", weights: { defi: 1 } };
  const base = { pricingStatus: "complete", unpricedCount: 0, chains: [{ chainName: "Ethereum" }],
    positions: [{ name: "Aave", price_status: "priced", value_usd: 100 }] };
  const run = (portfolio) => box.window.DefiProfiler.profile({ wallet: "synthetic", target, target_profile_id: "test", portfolio });
  const invalid = [null, {}, { ...base, positions: [] }, { ...base, partial: true }, { ...base, stale: true },
    { ...base, chains: [{ error: "timeout" }] }, { ...base, pricingStatus: "partial", unpricedCount: 1 },
    { ...base, positions: [{ name: "Aave", price_status: "unpriced", value_usd: null }] },
    { ...base, positions: [{ name: "Aave", price_status: "priced", value_usd: NaN }] },
    { ...base, positions: [{ name: "Aave", price_status: "priced", value_usd: 0 }] }];
  for (const [i, portfolio] of invalid.entries()) {
    const result = await run(portfolio);
    check(`alignment: unusable portfolio fixture ${i} abstains and makes no AI request`,
      result.score === null && result.unavailable && !result.recommendations.length && requests === 0);
  }
  ended = true;
  const refused = await run(base);
  check("alignment: expired session abstains on otherwise valid data", refused.score === null && refused.reason === "session_ended" && requests === 0);
  ended = false;
  const good = await run(base);
  check("alignment: eligible allocation preserves the existing local formula and AI fallback", good.score === 100 && good.source === "local" && requests === 1);
  const src = functionSource(read("assets/js/dashboard-risk.js"), "bandFor");
  const bandFor = new Function("window", `${src}; return bandFor;`)(box.window);
  check("alignment: the label and the sentence read one table: dashboard-risk.js holds no cut-off, and every value from 0 to 100 keeps its sentence",
    !scanSource("assets/js/dashboard-risk.js", read("assets/js/dashboard-risk.js")).sites.length &&
    Array.from({ length: 101 }, (_, i) => i).every((i) => box.window.DefiProfiler.alignmentRow(i).summary("X", []).startsWith(
      i >= 85 ? "Your portfolio is closely aligned" : i >= 65 ? "Slight drift" : i >= 40 ? "Meaningful drift" : "Portfolio is significantly off")));
  const page = read("dashboard/risk-profiler.html");
  check("alignment: the risk page loads the table before the script that reads it", page.indexOf("/assets/js/profiler.js") > 0 && page.indexOf("/assets/js/profiler.js") < page.indexOf("/assets/js/dashboard-risk.js"));
  check("alignment: all 101 values keep the target labels without wallet-credit classes",
    Array.from({ length: 101 }, (_, i) => i).every(i => {
      const b = bandFor(i);
      return b.label === (i >= 85 ? "On target" : i >= 65 ? "Slight drift" : i >= 40 ? "Drifting" : "Off target") &&
        b.cls.startsWith("defi-alignment--");
    }));

  // Trigger the controller's real expiry listener with a previously rendered
  // result. A refusal must clear old figures instead of just adding a warning.
  const elements = new Map(), events = new Map(), clearedTables = [];
  const el = id => {
    if (!elements.has(id)) elements.set(id, {
      textContent: "701", className: "old result", hidden: false, style: {}, attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k] ?? null; }, contains: () => false,
    });
    return elements.get(id);
  };
  const controller = {
    document: { readyState: "loading", activeElement: null, addEventListener() {}, getElementById: el },
    window: {
      addEventListener: (name, fn) => events.set(name, fn),
      DefiChartTable: { attach: (canvas, spec) => clearedTables.push(spec) },
    },
  };
  vm.runInNewContext(read("assets/js/dashboard-risk.js"), controller);
  events.get("defi:session-expired")();
  check("alignment controller: expiry replaces previously rendered score and counts and clears history/heatmap",
    ["risk-score", "risk-band", "risk-breaches", "risk-top-proto", "risk-top-pct", "risk-longtail"].every(id =>
      el(id).textContent === "Session ended" && el(id).attrs["data-state"] === "signed-out") &&
    el("risk-heatmap").textContent === "" && el("risk-recs").textContent === "" &&
    clearedTables.length === 2 && clearedTables.every(spec => spec.rows.length === 0));
  check("alignment controller: after expiry the refresh button is gone and the profile cards are text, not buttons",
    el("risk-actions").hidden === true && el("risk-profile-picker").attrs["data-mode"] === "read" && el("risk-breaches-note").textContent === "");
}

// What a holding is: chain and contract decide, never a name, and one function
// decides it for the score, the long-tail tile, the limits and the tables.
{
  const data = yaml.load(read("_data/risk_profiles.yml"));
  const sent = [];
  let answer = null; // null: the AI service fails
  const box = { window: { DEFI_PROTOCOL_CLASSES: data.protocol_classes, DEFI_CLASS_LABELS: data.class_labels, DEFI_HOLDING_GROUPS: data.holding_groups, DEFI_KNOWN_TOKENS: data.known_tokens },
    fetch: async (url, init) => { sent.push(JSON.parse(init.body)); return answer ? { ok: true, status: 200, json: async () => answer } : { ok: false, status: 502 }; }, console: { warn() {} } };
  vm.runInNewContext(read("assets/js/profiler.js"), box);
  const P = box.window.DefiProfiler;
  const target = { id: "balanced", ...data.profiles.find((p) => p.id === "balanced") };

  // The page's list is a copy; the Worker's is where each address was verified.
  const groups = { liquid_staking: "liquid_staking", stablecoin: "stablecoin_savings" };
  const verified = [
    ...Object.entries(YIELD_TOKENS).flatMap(([chain, list]) => list.map((t) => ({ chain, contract: t.contract.toLowerCase(), symbol: t.symbol, group: groups[t.category] }))),
    ...Object.entries(COMPOUND_V3_MARKETS).flatMap(([chain, list]) => list.map((t) => ({ chain, contract: t.address.toLowerCase(), symbol: t.symbol, protocol: "Compound" }))),
  ];
  const rows = (list) => list.map((t) => [t.chain, t.contract, t.symbol, t.group || "", t.protocol || ""].join(" ")).sort();
  check("profiler: the recognised tokens are exactly the Worker's verified ones", JSON.stringify(rows(data.known_tokens)) === JSON.stringify(rows(verified)), { page: rows(data.known_tokens), worker: rows(verified) });
  check("profiler: every recognised token leads to a known class or a named group, and every weighted class has a label",
    data.known_tokens.every((t) => (t.protocol ? t.protocol in data.protocol_classes : t.group in data.holding_groups)) &&
    data.profiles.every((p) => Object.keys(p.weights).every((k) => k in data.class_labels && k !== "unclassified")), data.holding_groups);

  const cUSDC = COMPOUND_V3_MARKETS.ethereum[0].address, stETH = YIELD_TOKENS.ethereum[0].contract, unknown = "0x" + "12".repeat(20);
  const pos = (contract, value, more) => ({ name: "Token", symbol: "T", chain: "Ethereum", chainId: "ethereum", contract, price_status: value == null ? "unpriced" : "priced", value_usd: value ?? null, ...more });
  const cls = (p) => P.classOf(p);
  check("profiler: a contract nobody recognises is unclassified, whatever it calls itself", cls(pos(unknown, 1)) === "unclassified" && cls(pos(unknown, 1, { name: "Aave", symbol: "Aave" })) === "unclassified" && cls(pos(unknown, 1, { name: "constructor" })) === "unclassified");
  check("profiler: a recognised contract counts only on its own chain", cls(pos(cUSDC, 1)) === "lending_bluechip" && cls(pos(cUSDC.toUpperCase().replace("0X", "0x"), 1)) === "lending_bluechip" && cls(pos(cUSDC, 1, { chainId: "base" })) === "unclassified" && cls(pos(cUSDC, 1, { chainId: undefined })) === "unclassified");
  check("profiler: native coins and staked tokens have no class in the target profiles", cls(pos("native", 1)) === "unclassified" && cls(pos(stETH, 1)) === "unclassified");
  check("profiler: a position reported without a contract is looked up by name; an unknown name is unclassified, not long tail",
    cls({ name: "Radiant", chain: "Arbitrum One" }) === "long_tail" && cls({ name: "Unknown Farm", chain: "Ethereum" }) === "unclassified" && cls({ name: "__proto__" }) === "unclassified");

  const wallet = (positions, more) => ({ pricingStatus: positions.some((p) => p.price_status !== "priced") ? "partial" : "complete",
    unpricedCount: positions.filter((p) => p.price_status !== "priced").length, chains: [{ chainName: "Ethereum" }], positions, ...more });
  const run = (positions, more) => { sent.length = 0; return P.profile({ wallet: "synthetic", target, target_profile_id: "balanced", portfolio: wallet(positions, more) }); };
  const withheld = (r) => r.score === null && r.unavailable === true && !r.limit_breaches.length && !r.recommendations.length && sent.length === 0;

  const tokens = await run([pos("native", 60, { name: "Native ETH", symbol: "ETH" }), pos("native", 10, { name: "Native ETH", symbol: "ETH", chain: "Base", chainId: "base" }), pos(stETH, 20, { name: "stETH" }), pos(unknown, 10, { name: "Aave" })]);
  check("profiler: a wallet held as tokens gets no score, no breaches, no recommendations and no AI request", withheld(tokens) && tokens.reason === "mostly_unclassified", tokens);
  check("profiler: the reason is one plain sentence", tokens.sentences.length === 1 && tokens.sentences[0] === "This page recognises only deposits in Compound's USDC markets so far. It cannot classify all of this wallet's priced value, so there is nothing to compare with a target.", tokens.sentences);
  check("profiler: what the wallet holds is still described: the largest asset across chains and plain groups, with no long tail",
    tokens.holdings.largest.name === "Native ETH" && P.percent(tokens.holdings.largest.share) === "70%" && tokens.holdings.largest.chains.join() === "Ethereum,Base" &&
    tokens.holdings.groups.map((g) => g.label + " " + P.percent(g.share)).join() === "Native coins 70%,Liquid staking tokens 20%,Other tokens 10%" &&
    !("long_tail" in tokens.holdings.classes), tokens.holdings);

  const split = (await run([pos(stETH, 10), pos(unknown, 40, { name: "One" }), pos(unknown, 30, { name: "Another", chain: "Base", chainId: "base" }), pos("native", 20)])).holdings.largest;
  check("profiler: the largest holding is the one with the most value, and one address on two chains is two tokens", split.name === "One" && P.percent(split.share) === "40%" && split.chains.join() === "Ethereum", split);

  const limit = await run([pos(cUSDC, 75), pos("native", 25)]);
  check("profiler: a quarter unclassified is still compared, and is named rather than counted as long tail",
    Number.isInteger(limit.score) && limit.class_actual.unclassified === 0.25 && !("long_tail" in limit.class_actual) && sent.length === 1 && !limit.limit_breaches.some((b) => /Long-tail/.test(b)), limit);
  check("profiler: the only positions it recognises are the Compound USDC markets its sentence names",
    data.known_tokens.filter((t) => t.protocol).length > 0 && data.known_tokens.filter((t) => t.protocol).every((t) => t.protocol === "Compound" && t.contract && verified.some((v) => v.chain === t.chain && v.contract === t.contract && /^cUSDC/.test(v.symbol))), data.known_tokens.filter((t) => t.protocol));
  const over = await run([pos(cUSDC, 74), pos("native", 26)]);
  check("profiler: more than a quarter is not", withheld(over) && over.reason === "mostly_unclassified" && over.sentences[0].endsWith("It cannot classify 26% of this wallet's priced value, so there is nothing to compare with a target."), over);
  check("profiler: the limit is one named constant", (read("assets/js/profiler.js").match(/0\.25/g) || []).length === 1 && /const MAX_UNCLASSIFIED_SHARE = 0\.25;/.test(read("assets/js/profiler.js")));
  check("profiler: the single-protocol limit is applied to protocols, not to a token that is merely held",
    (await run([pos(cUSDC, 80), pos("native", 20)])).limit_breaches.join() === "Compound concentration 80.0% exceeds target max 35%");

  const oneUnpriced = await run([pos(cUSDC, 90), pos("native", 10), pos(unknown, null, { name: "Mystery" })]);
  check("profiler: one token without a price withholds the score, is named, and the priced part is still described",
    withheld(oneUnpriced) && oneUnpriced.reasons.join() === "unpriced" && /^1 token has no price: Mystery \(Ethereum\)\. /.test(oneUnpriced.sentences[0]) &&
    oneUnpriced.holdings.unpriced.length === 1 && P.percent(oneUnpriced.holdings.largest.share) === "90%", oneUnpriced);
  const spoofed = await run([pos(unknown, 1, { name: "\u202eevil\u0007" + "x".repeat(200) }), pos("0x" + "13".repeat(20), null, { name: "", symbol: "" })]);
  check("profiler: a token's name is cut to a printable length without control characters, and a missing one is said",
    /^evilx+…$/.test(spoofed.holdings.largest.name) && spoofed.holdings.largest.name.length === 28 && spoofed.sentences[0].includes("Unnamed token (Ethereum)"), [spoofed.holdings.largest, spoofed.sentences]);
  const down = await run([], { pricingStatus: undefined });
  check("profiler: a service that did not answer is named and is not read as an empty wallet", withheld(down) && down.reason === "not_answered" && /^The portfolio service did not answer/.test(down.sentences[0]) && !/nothing|no holdings/i.test(down.sentences[0]), down.sentences);
  const halfRead = await run([pos("native", 5)], { chains: [{ chainName: "Ethereum" }, { chainName: "Polygon", errors: [{ source: "erc20" }] }] });
  check("profiler: a chain that could not be read is named", withheld(halfRead) && halfRead.reason === "partial_scan" && halfRead.sentences[0].startsWith("Polygon could not be read completely"), halfRead.sentences);

  const list = async (more) => (await run([pos(cUSDC, 90), pos("native", 10)], { chains: [{ chainName: "Ethereum", ...more }] })).reason;
  check("profiler: a chain whose token list may leave some out is not a full allocation, even when no token was found on it",
    (await list({ sources: ["native"], token_list: "recent_only" })) === "partial_scan" && (await list({ sources: ["native", "etherscan"] })) === "partial_scan" && (await list({ sources: ["native"], token_list: "complete" })) !== "partial_scan");

  // The AI request and its answer.
  answer = { success: true, profile: { summary: "Mostly lending.", recommendations: [{ project: "P", reason: "R", riskLevel: "Low" }] } };
  const ai = await run([pos(cUSDC, 100)]);
  check("profiler: the AI service is sent the alignment score under its own name, out of 100, and no wallet score",
    ai.source === "ai" && sent.length === 1 && sent[0].alignmentScore === ai.score && !("deFiScore" in sent[0]) && sent[0].recentActivity.includes("Alignment score: " + ai.score + "/100"), sent);
  const stand = [{ success: true, profile: { riskProfile: "Moderate", summary: "Please retry.", recommendations: ["a"], _raw: "hello" } }, { success: true, profile: { summary: "No list.", recommendations: [] } }, { success: true }];
  const fallbacks = [];
  for (const a of stand) { answer = a; fallbacks.push(await run([pos(cUSDC, 100)])); }
  check("profiler: an unreadable or incomplete AI answer is replaced as a whole by the rule-based text",
    fallbacks.every((r) => r.source === "local" && r.summary.startsWith("Meaningful drift from the Balanced target") && r.recommendations.length > 0), fallbacks.map((r) => [r.source, r.summary]));
}

// ── open acceptance (#523 "count 0"), pinned ───────────────────────────────
{
  const count = (state) => inv.scorers.filter((s) => s.state === state).length;
  const open = {
    private_copy: count("private_copy"),
    typed_cutoff: count("typed_cutoff"),
    unregistered: count("unregistered") + Object.values(inv.shared_tables).filter((t) => t.state === "unregistered").length,
    severity_conflict_files: Object.values(inv.severity_label_files).filter((v) => v.startsWith("conflict")).length,
    band_class_conflict_files: Object.values(inv.wallet_band_class_files).filter((v) => v.startsWith("conflict")).length,
    unregistered_scale_maps: inv.scale_maps.filter((m) => m.state === "unregistered").length,
    unregistered_composites: inv.composites.filter((c) => c.state === "unregistered").length,
  };
  for (const [k, v] of Object.entries(open)) console.log(`OPEN  #523 ${k}: ${v} (acceptance asks for 0)`);
  // #523 consolidation: private_copy 25 -> 0, typed_cutoff 4 -> 0,
  // severity_conflict_files 14 -> 8 (seven modules no longer carry the tier
  // words; the shared table does).
  // S21: the scan found defi-onchain.js#preliminaryScore (one unregistered
  // scale map, one composite); it was removed on the owner's decision of
  // 2026-12-18, so both counts are 0.
  // 8 -> 6: the protocol badge and the exposure scanner name their bands Green,
  // Yellow and Red.
  const PINNED = { private_copy: 0, typed_cutoff: 0, unregistered: 2, severity_conflict_files: 6, band_class_conflict_files: 0, unregistered_scale_maps: 0, unregistered_composites: 0 };
  const grew = Object.keys(PINNED).filter((k) => open[k] > PINNED[k]);
  check("no open count grew past its pinned value (lower the pin when one falls)", grew.length === 0, { open, PINNED });
  const fell = Object.keys(PINNED).filter((k) => open[k] < PINNED[k]);
  check("no open count fell without lowering its pin", fell.length === 0, { open, PINNED });
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
