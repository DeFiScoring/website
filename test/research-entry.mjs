// Public research entry points (#136, #135, #220).
//
// The asset research pages live at /research/. Until they are on the branch,
// every link to them sits behind the research_entry build flag, which is off
// by default, so a build never ships a link to a page it does not have. This
// suite reads the templates as text; it needs no Jekyll build.
//
// Standalone: `node test/research-entry.mjs`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// ── 1. the flag ─────────────────────────────────────────────────────────────
const config = read("_config.yml");
const flag = (config.match(/^research_entry:\s*(\S+)/m) || [])[1];
check("_config.yml declares research_entry as a boolean", flag === "true" || flag === "false", flag);
const researchPage = fs.existsSync(path.join(root, "research/index.html"));
check("research_entry is true only when research/index.html exists",
  flag !== "true" || researchPage, { flag, researchPage });

// ── 2. every /research/ link is guarded ─────────────────────────────────────
// Walk the Liquid if/unless/case/for blocks with a stack, so a nested
// `{% if %}` (the aria-current test in the default layout) does not end the
// guard early. A link is guarded when any enclosing block is
// `{% if site.research_entry %}`.
const OPEN = /^(if|unless|case|for)\b/;
const CLOSE = /^end(if|unless|case|for)\b/;
function unguardedResearchLinks(text) {
  const tokens = [];
  for (const m of text.matchAll(/\{%-?\s*([\s\S]*?)\s*-?%\}/g)) tokens.push({ at: m.index, end: m.index + m[0].length, tag: m[1] });
  for (const m of text.matchAll(/(?:href=["']|\]\()\/research\//g)) tokens.push({ at: m.index, link: true });
  tokens.sort((a, b) => a.at - b.at);
  const stack = [];
  const bad = [];
  let inComment = false;
  for (const t of tokens) {
    if (t.link) {
      if (!inComment && !stack.includes("research_entry")) bad.push(text.slice(0, t.at).split("\n").length);
      continue;
    }
    if (/^comment\b/.test(t.tag)) { inComment = true; continue; }
    if (/^endcomment\b/.test(t.tag)) { inComment = false; continue; }
    if (inComment) continue;
    if (OPEN.test(t.tag)) stack.push(/^if\s+site\.research_entry\s*$/.test(t.tag) ? "research_entry" : "other");
    else if (CLOSE.test(t.tag)) stack.pop();
  }
  return bad;
}

// The guard detector must be able to fail.
check("the guard check flags an unguarded link",
  unguardedResearchLinks('<a href="/research/">x</a>').length === 1, null);
check("the guard check accepts a link inside a nested block",
  unguardedResearchLinks('{% if site.research_entry %}{% if a %}x{% endif %}<a href="/research/">x</a>{% endif %}').length === 0, null);
check("the guard check flags a link after the guard closes",
  unguardedResearchLinks('{% if site.research_entry %}{% if a %}x{% endif %}{% endif %}<a href="/research/">x</a>').length === 1, null);

// Every template the site builds, outside the research pages themselves
// (research/** links to itself and is only built when it exists).
const SKIP_DIRS = new Set([".git", "_site", "node_modules", "vendor", "worker", "workers", "test",
  "migrations", "scripts", "validation", "docs", "attached_assets", "research", ".jekyll-cache", "assets"]);
const templates = [];
(function walk(dir) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    // test-dist-*: another suite's build, which can appear and vanish during this walk.
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !/^(\.|test-dist-)/.test(e.name)) walk(rel); continue; }
    if (/\.(html|md)$/.test(e.name) && !/^(README|SECURITY|SECRETS|CHANGELOG|AUDIT|DEPLOYMENT)/.test(e.name)) templates.push(rel);
  }
})("");
check("the template scan covers the home page, both layouts and the dashboard landing",
  ["index.html", "_layouts/default.html", "_layouts/dashboard.html", "dashboard/index.html"].every((f) => templates.includes(f)),
  templates.length);
// The research pages' own breadcrumb and section nav (#536) link to the index
// like the pages they are on. That holds only while nothing outside research/**
// includes them.
const CRUMBS = "_includes/research-crumbs.html", SECTION = "_includes/research-nav.html";
check("the research breadcrumb is included by research pages only",
  templates.includes(CRUMBS) && templates.filter((f) => /include\s+research-crumbs\.html/.test(read(f))).length === 0, null);
check("the research section nav is included by research pages only",
  templates.includes(SECTION) && templates.filter((f) => /include\s+research-nav\.html/.test(read(f))).length === 0, null);
const unguarded = {};
for (const f of templates) {
  if (f === CRUMBS || f === SECTION) continue;
  const bad = unguardedResearchLinks(read(f));
  if (bad.length) unguarded[f] = bad;
}
check("every link to /research/ in a template sits inside {% if site.research_entry %}",
  Object.keys(unguarded).length === 0, unguarded);

const nav = read("_data/nav.yml");
const researchItems = nav.split("\n").filter((l) => /path:\s*\/research\//.test(l));
check("nav.yml has a research entry", researchItems.length > 0, null);
check("every /research/ nav item carries flag: research_entry",
  researchItems.every((l) => /\bflag:\s*research_entry\b/.test(l)), researchItems);
const firstGroup = (nav.match(/^groups:\s*\n\s*- id:\s*(\S+)/m) || [])[1];
check("the research group comes before Wallet Scoring in the sidebar", firstGroup === "research", firstGroup);

// Each surface #136 names has its entry, and they say the same thing.
const landing = read("index.html");
const layout = read("_layouts/default.html");
// One header for both, so neither may carry a copy of its own.
const header = read("_includes/site-header.html");
for (const [f, s] of [["index.html", landing], ["_layouts/default.html", layout]]) {
  check(`${f} renders the shared header once and has no header of its own`,
    (s.match(/\{% include site-header\.html %\}/g) || []).length === 1 && !/<header\b|ds-nav/.test(s), null);
}
const dash = read("dashboard/index.html");
check("the shared header offers Research, marked current on /research/ pages",
  /<a href="\/research\/"\{% if url_head == '\/research\/' %\} aria-current="page"\{% endif %\}>Research<\/a>/.test(header) &&
  /assign url_head = page\.url \| slice: 0, 10/.test(header), null);
// The index runs on invented sample data, next to a hero that promises real
// numbers: both links say so in the same words, on a secondary button.
check("home hero offers the index as a secondary button that says sample data",
  /<a class="ds-btn ds-btn--ghost ds-btn--lg ds-btn--wrap" href="\/research\/">Preview the asset index \(sample data\)<\/a>/.test(landing), null);
check("signed-out dashboard landing offers the index in the same words, as a secondary button",
  /<div id="defi-home-empty"[\s\S]*?<a href="\/research\/" class="defi-btn defi-btn--ghost"[^>]*>Preview the asset index \(sample data\)<\/a>[\s\S]*?<\/div>/.test(dash), null);
check("dashboard-home.js still hides the signed-out block once a wallet is present",
  /getElementById\("defi-home-empty"\)[\s\S]{0,300}empty\.style\.display = "none"/.test(read("assets/js/dashboard-home.js")), null);

// ── 3. the wallet path is unchanged ─────────────────────────────────────────
check("home hero keeps Open dashboard → /dashboard/",
  /<a class="ds-btn ds-btn--primary ds-btn--lg" href="\/dashboard\/">\s*Open dashboard\s*<\/a>/.test(landing), null);
const hero = (landing.match(/<div class="ds-hero__cta">[\s\S]*?<\/div>/) || [""])[0];
const inOrder = (html, ...parts) => parts.map((x) => html.indexOf(x)).every((at, i, all) => at >= 0 && (i === 0 || all[i - 1] < at));
check("home hero lists Open dashboard, See how it works, then the research preview",
  inOrder(hero, "Open dashboard", "See how it works", "Preview the asset index (sample data)"), hero.length);
check("home hero: Open dashboard is the only primary link",
  (hero.match(/<a class="[^"]*ds-btn--primary[^"]*"[^>]*>/g) || []).join() === '<a class="ds-btn ds-btn--primary ds-btn--lg" href="/dashboard/">', hero.length);
check("signed-out dashboard landing asks for a sign-in, with a button",
  /<div id="defi-home-empty"[^>]*>\s*\{% include dashboard\/signed-out\.html [^%]*title="See your score/.test(dash) &&
  /<a class="defi-btn defi-btn--primary[^"]*" data-gate-signin href="\/account\/\?next=\{\{ page\.url \}\}">Sign in<\/a>/.test(read("_includes/dashboard/signed-out.html")) && !/Connect a wallet/.test(dash), null);
check("the shared header keeps 'Account / Sign in' and 'Open dashboard'",
  /<a href="\/account\/"\{% if page\.url == '\/account\/' %\} aria-current="page"\{% elsif url_section == '\/account\/' %\} aria-current="true"\{% endif %\}>Account \/ Sign in<\/a>/.test(header) &&
  header.includes('href="/dashboard/">Open dashboard</a>'), null);
// The link set is what every public page shows, in this order.
const wanted = ["/#features Features", "/#how How it works", "/research/ Research", "/methodology/ Methodology", "/pricing/ Pricing", "/account/ Account / Sign in", "/dashboard/ Open dashboard"];
const offered = [...header.slice(header.indexOf("<nav")).matchAll(/<a\b[^>]*?href="([^"]+)"(?:\{%.*?%\}| aria-current="page"|[^>{])*>([^<]+)<\/a>/g)].map((m) => `${m[1]} ${m[2]}`);
check("the shared header offers the seven links, in order", offered.join() === wanted.join(), offered);
// What opens the dashboard is named the same everywhere on the home page.
const opens = [...landing.matchAll(/<a\b[^>]*href="\/dashboard\/"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => m[1].trim());
check("every home page link to /dashboard/ says Open dashboard", opens.length === 2 && opens.every((t) => t === "Open dashboard"), opens);
check("home labels the sample score's subject as a wallet",
  /Subject: one wallet\. This is a wallet credit score\. It is not an asset risk rating or a protocol safety score\./.test(landing), null);

// ── 4. #135: the telemetry page is not in public navigation ─────────────────
check("no nav item points at /dashboard/market-intel/", !/path:\s*\/dashboard\/market-intel\//.test(nav), null);

// ── 5. #220 slice: the methodology anchors the research pages link to ───────
const meth = read("methodology.md");
for (const id of ["asset-risk", "ranking", "peer-groups", "sources"]) {
  check(`methodology.md defines #${id}`, new RegExp("^#{2,3} .*\\{#" + id + "\\}\\s*$", "m").test(meth), id);
}
const s6 = meth.slice(meth.indexOf("{#asset-risk}"));
check("methodology §6 says asset severity is 0 to 100 and higher means more risk",
  /risk severity from 0 to 100/.test(s6) && /\*\*Higher means more risk\.\*\*/.test(s6), null);
check("methodology §6 says the asset model and its data are demo",
  /demo model with synthetic data/.test(s6) && /none of them is a live or published rating/.test(s6), null);
check("methodology states the tie policy the fixtures cite: distinct ranks, asset ID ascending", /own rank[\s\S]*ordered by asset ID, ascending[\s\S]*1, 2, 3, 4/.test(s6) && !/1, 2, 2, 4|shares? a rank/.test(meth), null);
check("methodology §6 lists no severity bands (owner decision pending)",
  !/(Low|Moderate|Elevated|High|Severe) risk/.test(s6) && !/\|\s*Band\s*\|/.test(s6), null);
check("methodology §4 scopes 'never overridden by hand' to the wallet score",
  /The wallet score is computed at request time from these sources\. It is never set, adjusted, or overridden by hand\./.test(meth) &&
  !/No score is ever set, adjusted, or overridden by hand/.test(meth), null);

// ── activation guard (#597) ─────────────────────────────────────────────────
// The flag is turned on only from a commit whose CI ran the journey twice:
// the control on the default build, and the rehearsal on a flag-on copy
// built elsewhere. Once any of those steps is in the workflow, all of them
// must be (removing one fails here); with research_entry true they are
// required outright.
const REHEARSAL_STEPS = {
  control: /node test\/research-journey-a11y\.cjs --expect-off\b/,
  // Jekyll's `--config a,b --destination X`, or the Node build's overlay
  // (scripts/build-site.mjs SITE_CONFIG / --config, SITE_OUT / --out), #79.
  // Either way the copy must not land on _site or dist.
  "flag-on build to a separate destination": new RegExp([
    /jekyll build\b[^\n]*--config _config\.yml,[^\n]*flag-on[^\n]*--destination\s+(?!_site\b)\S+/.source,
    /^(?=[^\n]*node scripts\/build-site\.mjs)(?=[^\n]*(?:SITE_CONFIG=|--config[ =])"?_config\.yml,[^\n]*flag-on)(?=[^\n]*(?:SITE_OUT=|--out[ =])(?!"?(?:_site|dist)\b)\S+)/.source,
  ].join("|"), "m"),
  rehearsal: /SITE_DIR=\S+[^\n]*node test\/research-journey-a11y\.cjs(?![^\n]*--expect-off)/,
  "onboarding on the flag-on copy": /SITE_DIR=\S+[^\n]*node test\/onboarding-a11y\.cjs/,
  "access states on the flag-on copy": /SITE_DIR=\S+[^\n]*node test\/access-state-a11y\.cjs/,
};
function activationProblems(yml, flagOn) {
  const have = Object.fromEntries(Object.entries(REHEARSAL_STEPS).map(([k, re]) => [k, re.test(yml)]));
  const any = Object.values(have).some(Boolean);
  if (!flagOn && !any) return [];
  return Object.entries(have).filter(([, v]) => !v).map(([k]) => `${flagOn ? "research_entry is true but" : "the rehearsal is partial:"} no ${k} step`);
}
{
  const full = [
    "      - run: node test/research-journey-a11y.cjs --expect-off",
    "      - run: bundle exec jekyll build --config _config.yml,\"$RUNNER_TEMP/flag-on.yml\" --destination \"$RUNNER_TEMP/site-research-on\"",
    "      - run: SITE_DIR=\"$RUNNER_TEMP/site-research-on\" node test/research-journey-a11y.cjs",
    "      - run: SITE_DIR=\"$RUNNER_TEMP/site-research-on\" node test/onboarding-a11y.cjs",
    "      - run: SITE_DIR=\"$RUNNER_TEMP/site-research-on\" node test/access-state-a11y.cjs",
  ];
  const without = (i) => full.filter((_, j) => j !== i).join("\n");
  check("activation guard: flag off and no rehearsal steps is allowed (today's state)", activationProblems("", false).length === 0);
  check("activation guard: flag on without the steps fails, naming each", activationProblems("", true).length === Object.keys(REHEARSAL_STEPS).length);
  check("activation guard: flag on with every step passes", activationProblems(full.join("\n"), true).length === 0, activationProblems(full.join("\n"), true));
  check("activation guard: removing the control fails", activationProblems(without(0), false).some((p) => /no control step/.test(p)));
  check("activation guard: removing the rehearsal fails", activationProblems(without(2), false).some((p) => /no rehearsal step/.test(p)));
  check("activation guard: a flag-on build into _site (overwriting the default) is not the rehearsal build",
    activationProblems(full.join("\n").replace(/--destination \S+/, "--destination _site"), false).some((p) => /separate destination/.test(p)));
  check("activation guard: removing a neighbour suite fails", activationProblems(without(3), false).some((p) => /onboarding/.test(p)));
  // The same rehearsal with the Node build (#79): the overlay replaces Jekyll.
  const nodeBuild = "      - run: SITE_OUT=\"$RUNNER_TEMP/site-research-on\" SITE_CONFIG=_config.yml,\"$RUNNER_TEMP/flag-on.yml\" node scripts/build-site.mjs";
  const nodeFull = full.map((l, i) => (i === 1 ? nodeBuild : l));
  check("activation guard: the Node build's config overlay counts as the flag-on build",
    activationProblems(nodeFull.join("\n"), true).length === 0, activationProblems(nodeFull.join("\n"), true));
  check("activation guard: a Node flag-on build into _site or dist is not the rehearsal build",
    ["_site", "dist"].every((d) => activationProblems(nodeFull.join("\n").replace(/SITE_OUT=\S+/, `SITE_OUT=${d}`), false).some((p) => /separate destination/.test(p))));
  check("activation guard: a Node build without the flag-on overlay is not the rehearsal build",
    activationProblems(nodeFull.join("\n").replace(/ SITE_CONFIG=\S+/, ""), false).some((p) => /separate destination/.test(p)));
  const yml = read(".github/workflows/tests.yml");
  const problems = activationProblems(yml, flag === "true");
  check("activation guard: tests.yml and _config.yml agree (#597)", problems.length === 0, problems);
  if (!problems.length && !REHEARSAL_STEPS.control.test(yml)) console.log("NOTE  tests.yml has no rehearsal steps yet (S03 applies them, #597); research_entry must stay false until it does");
  const doc = read("docs/research-journey.md");
  check("docs/research-journey.md states the activation rule and names the rehearsal step",
    /only from a commit whose[^.]*rehearsal[^.]*green/i.test(doc) && /--expect-off/.test(doc), null);
}

// ── the field tables in docs/research-journey.md (#216) ─────────────────────
{
  const doc = read("docs/research-journey.md");
  const row = JSON.parse(read("docs/data-contracts/schemas/read-api-v1.schema.json")).$defs.rankingRow;
  const fields = Object.assign({}, ...[row, ...(row.allOf || [])].flatMap((x) => [x, ...(x.oneOf || [])]).map((x) => x.properties || {}));
  const rows = doc.split("\n").filter((l) => /\| (served|demo) \|$/.test(l)).map((l) => l.split("|").map((c) => c.trim()));
  const names = (r) => [...r[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const served = rows.filter((r) => r[7] === "served").flatMap(names);
  check("journey contract: every field called served is in the published ranking row", served.length >= 9 && served.every((f) => f in fields), served.filter((f) => !(f in fields)));
  const statuses = JSON.parse(read("docs/data-contracts/schemas/read-api-v1.schema.json")).$defs.rankStatus.enum;
  check("journey contract: rank_status lists the published values", statuses.every((v) => rows.find((r) => names(r)[0] === "rank_status")[5].includes("`" + v + "`")), statuses);
  const fx = fs.readdirSync(path.join(root, "assets/fixtures/research/assets")).map((f) => JSON.parse(read("assets/fixtures/research/assets/" + f)));
  const snap = fx.flatMap((d) => Object.values(d.snapshots)).find((x) => x.rating?.value != null && x.dimensions?.length && x.evidence?.length);
  const from = { rating: snap.rating, dimensions: snap.dimensions[0], evidence: snap.evidence[0] };
  const missing = rows.filter((r) => r[7] === "demo").flatMap((r) => {
    let group = null;
    return names(r).filter((n) => { const m = n.match(/^(\w+)(?:\[\])?\.(\w+)$/); if (m) group = m[1]; return !((m ? m[2] : n.slice(1)) in (from[group] || {})); });
  });
  check("journey contract: every field called demo is in the demo fixture", rows.some((r) => r[7] === "demo") && !missing.length, missing);
  // A heading names its routes; "not served" in it means the client holds them back as pending.
  const client = read("assets/js/api-client.js");
  const list = (name, close) => [...client.match(new RegExp("var " + name + " = [^\\[{]*[\\[{]([\\s\\S]*?)\\n  " + close))[1].matchAll(/"(\/api\/v1\/[^"]+)"/g)].map((m) => m[1]);
  const pending = list("PENDING", "\\}"), called = list("ROUTES", "\\]");
  const heads = doc.split("\n").filter((l) => l.startsWith("### ")).flatMap((l) => [...l.matchAll(/`GET (\/api\/v1\/[^`]+)`/g)].map((m) => ({ url: m[1], served: !/not served/.test(l) })));
  const wrong = heads.filter((h) => (h.served ? !called.includes(h.url) || pending.includes(h.url) : !pending.includes(h.url)));
  check("journey contract: each route is called served or not served as the client has it", heads.length === 4 && !wrong.length, wrong.length ? wrong : heads);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
