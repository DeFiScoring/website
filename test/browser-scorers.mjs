// #523: browser-side scorers are inventoried, and an unlisted one fails.
//
// Checks:
//   - docs/data-contracts/browser-scorers.json lists exactly the scorer
//     sites, severity-label files and wallet-band-class files that
//     scripts/browser-scorers.mjs finds in assets/js, with the same cut-offs;
//   - every entry states scale, direction, quantity, output, model, state
//     and a proposed disposition;
//   - the registered scorer's cut-offs equal its registry parameters;
//   - every private copy of the RWA grade and tier table gives the same
//     answer as rwa-asset-score.js for every integer 300-850, so replacing
//     the copies with one shared table moves no displayed grade;
//   - the typed wallet and protocol cut-offs agree, or are recorded as not
//     agreeing, with the Worker tables;
//   - synthetic scripts fail the scan: an unlisted gradeFor, a severity
//     label in an unlisted file, a wallet band class in an unlisted file,
//     a changed cut-off and a stale entry.
//
// The issue's "count 0" acceptance (no private copies, no typed cut-offs, no
// severity label on another quantity) is not met. The open counts are
// printed as OPEN lines and pinned, so they can only go down together with
// the inventory.
import fs from "node:fs";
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

// ── registered scorers equal their registry parameters ─────────────────────
{
  const byId = new Map(LEGACY_MODELS.map((m) => [`${m.family.family_id}@${m.version}`, m]));
  const registered = inv.scorers.filter((s) => /^[a-z0-9-]+@[a-z0-9.-]+$/.test(s.model));
  check("at least one scorer is registered", registered.length > 0, registered.length);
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
}

// ── private copies behave exactly like rwa-asset-score.js ──────────────────
function load(file, name) {
  const src = functionSource(read(file), name);
  if (!src) return null;
  return new Function(`${src}; return ${name};`)();
}
{
  const gradeOf = load("assets/js/rwa-asset-score.js", "gradeOf");
  const tierOf = load("assets/js/rwa-asset-score.js", "tierOf");
  check("rwa-asset-score.js gradeOf and tierOf load", typeof gradeOf === "function" && typeof tierOf === "function");
  const copies = inv.scorers.filter((s) => s.state === "private_copy" && /#(gradeFor|tierFor)$/.test(s.site));
  check("the inventory names private grade and tier copies", copies.length > 0, copies.length);
  for (const s of copies) {
    const [file, name] = s.site.split("#");
    const fn = load(file, name);
    const ref = name === "gradeFor" ? gradeOf : tierOf;
    const diff = [];
    for (let x = 300; x <= 850; x++) if (fn(x) !== ref(x)) diff.push(x);
    check(`${s.site} equals rwa-asset-score.js for every integer 300-850`, fn && diff.length === 0, diff.slice(0, 10));
  }
}

// ── typed wallet and protocol cut-offs against the Worker tables ───────────
{
  const floors = WALLET_BANDS.map((b) => b.floor).filter((f) => typeof f === "number");
  const entry = (site) => inv.scorers.find((s) => s.site === site);
  const home = entry("assets/js/dashboard-home.js#renderCredential");
  check("dashboard-home.js 720 equals the Worker Excellent floor (a typed copy, recorded typed_cutoff)",
    home && home.state === "typed_cutoff" && WALLET_BANDS[0].key === "excellent" && WALLET_BANDS[0].floor === home.cutoffs[0], [home && home.cutoffs, WALLET_BANDS[0]]);
  const onb = entry("assets/js/onboarding.js#runFirstScan");
  check("onboarding.js 670 is not a Worker band floor (recorded typed_cutoff with no basis)",
    onb && onb.state === "typed_cutoff" && !floors.includes(onb.cutoffs[0]), [onb && onb.cutoffs, floors]);
  const rows = entry("assets/js/risk-scanner.js#renderRows");
  const edges = [80, 50];
  check("risk-scanner.js 80/50 fallback band equals protocol-score.js band() at its edges",
    rows && edges.every((e) => rows.cutoffs.includes(e)) && protocolBand(80) === "green" && protocolBand(79) === "yellow" && protocolBand(50) === "yellow" && protocolBand(49) === "red",
    rows && rows.cutoffs);
}

// ── synthetic scripts fail the scan ────────────────────────────────────────
{
  const merged = (extra) => {
    const s = scanSource(extra.file, extra.text);
    return { sites: [...scan.sites, ...s.sites], severity: [...scan.severity, ...s.severity], bandClass: [...scan.bandClass, ...s.bandClass] };
  };
  const unlisted = inventoryProblems(merged({ file: "assets/js/new-module.js", text: "function gradeFor(score) {\n  return score >= 700 ? 'A' : 'B';\n}\n" }), inv);
  check("an unlisted gradeFor fails", unlisted.some((p) => p.startsWith("unlisted scorer assets/js/new-module.js#gradeFor")), unlisted);
  const sev = inventoryProblems(merged({ file: "assets/js/new-module.js", text: "const label = safety >= 80 ? 'Low Risk' : 'High risk';\n" }), inv);
  check("a severity label in an unlisted file fails", sev.some((p) => p === "unlisted severity label use in assets/js/new-module.js"), sev);
  const band = inventoryProblems(merged({ file: "assets/js/new-module.js", text: "el.className = 'defi-band--Good';\n" }), inv);
  check("a wallet band class in an unlisted file fails", band.some((p) => p === "unlisted wallet band class use in assets/js/new-module.js"), band);
  const changed = scan.sites.map((s) => s.site === "assets/js/custody-por.js#tierFor" ? { ...s, cutoffs: [740, 650, 550] } : s);
  const ch = inventoryProblems({ ...scan, sites: changed }, inv);
  check("a changed cut-off fails", ch.some((p) => p.startsWith("cut-offs differ for assets/js/custody-por.js#tierFor")), ch);
  const stale = inventoryProblems({ ...scan, sites: scan.sites.filter((s) => s.site !== "assets/js/onboarding.js#runFirstScan") }, inv);
  check("a removed scorer leaves a stale entry that fails", stale.some((p) => p.startsWith("stale inventory entry assets/js/onboarding.js#runFirstScan")), stale);
  const comment = scanSource("assets/js/x.js", "// score >= 700 is Low Risk\n * score < 60\nconst a = 1;\n");
  check("comment lines are not scorers or labels", comment.sites.length === 0 && comment.severity.length === 0, comment);
  const arrow = scanSource("assets/js/x.js", "const tier = (score) =>\n  score >= 750 ? 'x' : 'y';\n");
  check("an arrow-function scorer is keyed by its name", arrow.sites.length === 1 && arrow.sites[0].function === "tier", arrow.sites);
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
  };
  for (const [k, v] of Object.entries(open)) console.log(`OPEN  #523 ${k}: ${v} (acceptance asks for 0)`);
  const PINNED = { private_copy: 25, typed_cutoff: 4, unregistered: 3, severity_conflict_files: 14, band_class_conflict_files: 1 };
  const grew = Object.keys(PINNED).filter((k) => open[k] > PINNED[k]);
  check("no open count grew past its pinned value (lower the pin when one falls)", grew.length === 0, { open, PINNED });
  const fell = Object.keys(PINNED).filter((k) => open[k] < PINNED[k]);
  check("no open count fell without lowering its pin", fell.length === 0, { open, PINNED });
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
