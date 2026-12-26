// #713 prototype pages: prototype/713/ is generated from the design boards in
// docs/design/issue-713/ by scripts/build-prototype-713.mjs. These checks keep
// the pages in step with the boards and keep them out of search and the nav:
// every page is noindex and carries the research-prototype banner, robots.txt
// disallows /prototype/, no page fetches anything, and no site page links in.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAll } from "../scripts/build-prototype-713.mjs";
import { register, serialize, frames, boards, states } from "../scripts/prototype-713-coverage.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "prototype/713");

let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (cond) console.log(`PASS  ${name}`);
  else { failed++; console.log(`FAIL  ${name}${detail === undefined ? "" : `  →  ${JSON.stringify(detail).slice(0, 400)}`}`); }
}

const built = buildAll();
const stale = [...built].filter(([rel, c]) => c !== null && (!fs.existsSync(path.join(OUT, rel)) || fs.readFileSync(path.join(OUT, rel), "utf8") !== c)).map(([rel]) => rel);
check("prototype/713 matches the boards (run node scripts/build-prototype-713.mjs)", stale.length === 0, stale.slice(0, 10));

const onDisk = [];
for (const d of fs.readdirSync(OUT, { withFileTypes: true })) {
  if (d.isDirectory()) for (const f of fs.readdirSync(path.join(OUT, d.name))) onDisk.push(`${d.name}/${f}`);
  else onDisk.push(d.name);
}
const orphans = onDisk.filter((f) => !built.has(f));
check("no page without a board", orphans.length === 0, orphans);

const pages = onDisk.filter((f) => f.endsWith(".html"));
check("pages were generated for all three passes", ["pass1", "pass2", "pass3"].every((p) => pages.some((f) => f.startsWith(p + "/"))) && pages.length > 60, pages.length);
const read = (f) => fs.readFileSync(path.join(OUT, f), "utf8");
check("every page is noindex", pages.every((f) => /<meta name="robots" content="noindex, nofollow">/.test(read(f))), pages.filter((f) => !/noindex/.test(read(f))));
check("every board page carries the research-prototype banner", pages.filter((f) => f !== "screens.html").every((f) => /class="p713-bar" role="note"><strong>Research prototype<\/strong><span>Simulated data · not the DeFi Scoring product/.test(read(f))));
check("no page or the runtime fetches anything", ![...pages, "dc-lite.js"].some((f) => /\bfetch\(|XMLHttpRequest|sendBeacon|new WebSocket|EventSource\(/.test(read(f))),
  [...pages, "dc-lite.js"].filter((f) => /\bfetch\(|XMLHttpRequest|sendBeacon|new WebSocket|EventSource\(/.test(read(f))));
check("no page uses eval or new Function (the CSP has no unsafe-eval)", ![...pages, "dc-lite.js"].some((f) => /\beval\(|new Function\(/.test(read(f))));

const links = [];
for (const f of pages) for (const m of read(f).matchAll(/"href":"([^"]+)"|href="([^"]+)"/g)) {
  const h = m[1] || m[2];
  if (/^(https?:|mailto:|data:|blob:|#)/.test(h) || h.includes("{{")) continue; // holes are resolved by dc-lite.js at run time
  const target = path.normalize(path.join(path.dirname(f), h.split(/[?#]/)[0]));
  if (h.split(/[?#]/)[0] && !onDisk.includes(target.split(path.sep).join("/")) && target !== "dc-lite.js") links.push(`${f} → ${h}`);
}
check("every link between prototype pages resolves", links.length === 0, links.slice(0, 10));

const robots = fs.readFileSync(path.join(root, "robots.txt"), "utf8");
check("robots.txt disallows /prototype/", /^Disallow: \/prototype\/$/m.test(robots));

const inbound = [];
const skip = new Set(["prototype", "docs", "node_modules", "dist", "_site", "test", "scripts", ".git"]);
(function walk(dir, rel) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (!rel && skip.has(e.name)) continue;
    if (e.isDirectory()) { if (!e.name.startsWith(".")) walk(path.join(dir, e.name), r); }
    else if (/\.(html|md|js|liquid)$/.test(e.name) && /\/prototype\/713|href="\/prototype/.test(fs.readFileSync(path.join(dir, e.name), "utf8"))) inbound.push(r);
  }
})(root, "");
check("no site page links to the prototype (it stays out of the nav)", inbound.length === 0, inbound);

// ── Coverage register (#713, #716–#742) ─────────────────────────────────────
// docs/design/issue-713/coverage.json is generated from the Coverage3 board and
// issue-map.json (each design issue's "Coverage from #713" table).
const DESIGN = path.join(root, "docs/design/issue-713");
const reg = register();
check("coverage.json matches Coverage3 and issue-map.json (run node scripts/prototype-713-coverage.mjs)",
  fs.existsSync(path.join(DESIGN, "coverage.json")) && fs.readFileSync(path.join(DESIGN, "coverage.json"), "utf8") === serialize(reg));
const ids = reg.entries.map((e) => e.id);
check("the register has the 203 checklist entries of #713, each once", ids.length === 203 && new Set(ids).size === 203, { n: ids.length, unique: new Set(ids).size });
const map = JSON.parse(fs.readFileSync(path.join(DESIGN, "issue-map.json"), "utf8"));
const issues = Object.keys(map).map(Number).sort((a, b) => a - b);
check("issue-map.json names every design issue #716–#742, each with its prompt", issues.length === 27 && issues[0] === 716 && issues[26] === 742 &&
  issues.every((n) => /^P\d\d$/.test(map[n].prompt)) && new Set(issues.map((n) => map[n].prompt)).size === 27);
const owners = {};
for (const n of issues) for (const id of map[n].ids) (owners[id] ||= []).push(n);
check("every entry belongs to exactly one design issue", ids.every((id) => (owners[id] || []).length === 1) && Object.keys(owners).length === 203,
  ids.filter((id) => (owners[id] || []).length !== 1));
check("every phone and desktop frame named in Coverage3 is a board", reg.entries.every((e) => !e.unresolved.length), reg.entries.filter((e) => e.unresolved.length).map((e) => `${e.id}: ${e.unresolved}`));
const known = boards();
check("every board an issue lists exists and has a prototype page", Object.values(reg.issues).every((v) => v.boards.every((b) => known.has(b) && fs.existsSync(path.join(OUT, b + ".html")))));
check("an entry marked designed on phone and desktop has both frames; a gap has none",
  reg.entries.every((e) => (e.status !== "Designed · phone and desktop" || (e.phone.length && e.desktop.length)) && (e.status !== "Gap" || (!e.phone.length && !e.desktop.length))));
check("frame resolution: a note after a frame name is not a frame", JSON.stringify(frames("P15Desk · reserves | Unknown proxy state (version intervals | P1 · Overview", new Map([["pass3/P15Desk", 1], ["pass1/Overview", 1]]))) ===
  JSON.stringify({ frames: ["pass3/P15Desk", "pass1/Overview"], unresolved: [] }));
check("frame resolution: P4 and P5 prefixes resolve to pass 4 and pass 5 boards", JSON.stringify(frames("P4 · D10Phone · sandbox | P5 · P03_1440", new Map([["pass4/D10Phone", 1], ["pass5/P03_1440", 1]]))) ===
  JSON.stringify({ frames: ["pass4/D10Phone", "pass5/P03_1440"], unresolved: [] }));
check("frame resolution: an unknown board name is reported, never dropped", frames("Q99Desk", new Map()).unresolved.length === 1);
check("states: the three parts are read apart, and a missing one is null, never assumed",
  JSON.stringify([states("Empty: None yet · Failure: Feed down · → Try again · then reopen"), states("Failure: Stale"), states("Failure: —"), states("Not recorded")]) ===
  JSON.stringify([{ empty: "None yet", failure: "Feed down", recovery: "Try again · then reopen" }, { empty: null, failure: "Stale", recovery: null }, { empty: null, failure: null, recovery: null }, { empty: null, failure: null, recovery: null }]));
check("an entry with no recorded way back or state says so under open", reg.entries.every((e) => ["back", "empty", "failure", "recovery"].every((k) =>
  (e[k] === null) === e.open.includes(k === "back" ? "back path not recorded" : `${k} state not recorded`))));
const readme = fs.readFileSync(path.join(DESIGN, "README.md"), "utf8").replace(/\s+/g, " ");
const t = reg.totals;
check("README coverage totals match the register", readme.includes(`${t.both} are designed on phone and desktop`) && readme.includes(`${t.no_phone_frame} entries`) &&
  readme.includes(`${t.not_recorded.back} entries have no way back, ${t.not_recorded.empty} no empty state, ${t.not_recorded.failure} no failure state and ${t.not_recorded.recovery} no recovery state`) &&
  readme.includes(`${t.no_desktop_frame} entries`) && readme.includes(`${t.partial} in part`), t);
// The emulated audit is never presented as a device, assistive-technology or participant test.
const ev = path.join(DESIGN, "qa/emulation.json");
if (fs.existsSync(ev)) {
  const e = JSON.parse(fs.readFileSync(ev, "utf8"));
  check("qa/emulation.json is labelled emulation, lists only prototype pages, and recorded no failure", e.kind === "emulation" && e.checks.failed === 0 &&
    Object.keys(e.pages).every((p) => known.has(p.replace(/\.html$/, ""))));
  check("no coverage entry is marked tested by the emulated audit", reg.totals.tested_with_people_or_devices === 0 || !/emulat/i.test(JSON.stringify(reg.entries.map((x) => x.test))));
  const md = fs.readFileSync(path.join(DESIGN, "qa/emulation.md"), "utf8");
  check("qa/emulation.md says it is emulation, not a device or participant test", /\*\*This is emulation\.\*\*/.test(md) && /not a\s+physical iOS Safari/.test(md));
}

// P-01's collateral is one token on every board: sSTK-A, issued by LS-1 and priced from RF-1 (README, "Shared fixture").
{
  const src = path.join(root, "docs/design/issue-713");
  const boards = fs.readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith(".dc.html"));
  const other = boards.filter((f) => /wSTK-1|wstETH|\bSI-3\b|\bOF-2\b|\bO-1\b/.test(fs.readFileSync(path.join(src, f), "utf8")));
  check("no board names another token, issuer or price feed for P-01's collateral", boards.length > 60 && other.length === 0, other);
  const text = (b) => fs.readFileSync(path.join(src, `${b}.dc.html`), "utf8");
  const missing = (list, want) => list.filter((b) => !text(b).includes(want));
  // Every amount of sSTK-A on a board that is not about the protocol's own totals has to be P-01's or P-02's.
  const portfolio = ["pass3/C16Desk", "pass3/F18Desk", "pass3/F18Phone", "pass3/F18Import", "pass3/K4DPortfolioPhone", "pass3/W14Desk", "pass3/W14Phone", "pass4/F18Csv"];
  const wrong = portfolio.flatMap((b) => (text(b).match(/\d[\d,.]*(?= sSTK-A)/g) || []).filter((n) => !["10.3713", "0.8500", "0.8000"].includes(n)).map((n) => `${b}: ${n}`)); // 0.8000 is P-00's 2024 liquidation
  const noAmount = missing([...portfolio, "pass3/P15Desk", "pass3/P15Contract"], "10.3713 sSTK-A");
  check("every board that states P-01's collateral amount says 10.3713 sSTK-A", !wrong.length && !noAmount.length, { wrong, noAmount });
  const noPrice = missing(["pass3/C16Desk", "pass3/C16Phone", "pass3/P15Desk", "pass3/P15Contract"], "1,205.25");
  const noRate = missing(["pass3/C16Desk", "pass3/C16Phone", "pass3/C16Depeg", "pass3/F18Desk", "pass3/P15Desk"], "1.0042");
  const noUnder = missing(["pass3/F18Desk", "pass3/F18Import", "pass3/K4DPortfolioPhone", "pass4/F18Csv"], "10.4149");
  const oldFigures = boards.filter((f) => /USD 2,500\.00|\b6\.25(?:00)? STK-1|STK-1,? 6\.25\b|1\.2500 STK-1/.test(fs.readFileSync(path.join(src, f), "utf8")));
  check("the boards carry sSTK-A's price, redemption rate and underlying amount, and none of the old figures", ![noPrice, noRate, noUnder, oldFigures].some((x) => x.length), { noPrice, noRate, noUnder, oldFigures });
  // P-02 holds the same token and owes sUSD-E, which has no price. No board may give it other collateral or a USD debt.
  const book = ["pass3/F18Desk", "pass3/F18Phone", "pass3/F18Import", "pass3/K4DPortfolioPhone", "pass4/F18Csv"];
  const oldP02 = boards.filter((f) => /[46],000(?:\.00)? sUSD-A|debt USD 2,400|P-02 · sUSD-A|collateral of P-02 ·|sUSD-[AG][^.<']{0,20}collateral of P-02|P-02 collateral price|USD 16,000/.test(fs.readFileSync(path.join(src, f), "utf8")));
  const noP02 = missing([...book, "pass3/C16Desk"], "0.8500 sSTK-A");
  const noP02Value = missing([...book, "pass5/P06"], "1,024.46").filter((b) => !text(b).includes("1024.46"));
  const noP02Debt = missing([...book, "pass3/C16Desk", "pass3/C16Depeg", "pass5/P06"], "600 sUSD-E");
  check("every board gives P-02 0.8500 sSTK-A and an unpriced sUSD-E debt", ![oldP02, noP02, noP02Value, noP02Debt].some((x) => x.length), { oldP02, noP02, noP02Value, noP02Debt });
  const noDebtToken = missing(["pass3/C16Phone", "pass5/P03", "pass5/P04", "pass5/P08"], "sUSD-E");
  const noGross = missing(["pass3/F18Desk", "pass3/S17Dossier", "pass3/S17Phone", "pass3/W14Desk", "pass3/W14Phone", "pass4/R00States"], "17,024.46");
  check("boards that quote Book North's known gross include P-02's collateral", !noDebtToken.length && !noGross.length, { noDebtToken, noGross });
  // sUSD-G is the coin that loses its peg (prompt 16). sUSD-A holds its peg, so prompt 16 names it only as the other side of DX-1.
  const depegA = ["pass3/C16Desk", "pass3/C16Phone", "pass3/C16Depeg", "pass3/M25Registry", "pass3/M25Review", "pass3/K4DOpsPhone", "pass4/R00States"].filter((b) => /sUSD-A/.test(text(b).replace(/sSTK-A\/sUSD-A/g, "")));
  const noDepegG = missing(["pass3/C16Desk", "pass3/C16Phone", "pass3/C16Depeg", "pass4/R00States"], "sUSD-G");
  const pegG = boards.filter((f) => /^pass3\/[PR]1[35]/.test(f) && /sUSD-G/.test(fs.readFileSync(path.join(src, f), "utf8")));
  check("the depegged coin is sUSD-G, and sUSD-A is never shown under peg", ![depegA, noDepegG, pegG].some((x) => x.length), { depegA, noDepegG, pegG });
  const px = 1205.25, p2 = 0.85 * px; // P-02's 14 Dec health factor on the V19 boards is 1.43, at an index of 1.0000 against 0.9542 now
  check("P-02's figures agree with its price and its recorded 14 Dec health factor", p2.toFixed(2) === "1024.46" && ((p2 / 0.9542) * 0.8 / 600).toFixed(2) === "1.43" && text("pass3/V19Desk").includes("'1.43'"));
}

// A button that shows or shortens an address or value changes its label, so its state is aria-expanded (Q12Handoff, FullValue).
// With aria-pressed as well, a screen reader hears the change twice: "Shorten values, pressed".
{
  const src = path.join(root, "docs/design/issue-713");
  const pressed = [], expanded = [];
  for (const f of fs.readdirSync(src, { recursive: true }).map(String).filter((x) => x.endsWith(".dc.html"))) {
    const s = fs.readFileSync(path.join(src, f), "utf8");
    const labels = new Set([...s.matchAll(/(\w+): [^,'\n]+ \? '(?:Show|Hide|Shorten|Abbreviate)[^']*' : '(?:Show|Hide|Shorten|Abbreviate)[^']*'/g)].map((m) => m[1]));
    for (const [, tag, label] of s.matchAll(/<button\b([^>]*)>\s*\{\{ (?:\w+\.)*(\w+) \}\}\s*<\/button>/g)) if (labels.has(label)) (/aria-pressed=/.test(tag) ? pressed : /aria-expanded=/.test(tag) ? expanded : []).push(f);
  }
  check("buttons that show or shorten a value use aria-expanded, not aria-pressed", pressed.length === 0 && expanded.length >= 18, { pressed, expanded: expanded.length });
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall prototype checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
