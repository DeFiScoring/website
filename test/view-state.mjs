// Saved-view parameters (#233), without a browser: canonical form is stable
// under reordering, defaults and transient keys vanish, unknown and invalid
// keys are dropped and listed, compare order is kept, old-schema views
// migrate with notices, and opening applies the pin. The views client never
// stores anything in the browser.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const F = require("./fixtures/saved-views/build.cjs").build(path.join(root, "assets/fixtures/research"));
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const js = (f) => fs.readFileSync(path.join(root, "assets/js", f), "utf8");
const sb = { window: {}, URLSearchParams };
vm.createContext(sb);
vm.runInContext(js("view-state.js"), sb);
const V = sb.window.DefiViewState;
const plain = (x) => JSON.parse(JSON.stringify(x));

// Canonical stability over every ordering of the same filters.
const base = { cohort: "fungible", band: "low", status: "rated", q: "  aur ", sort: "-severity", class: "stablecoin", as_of: "2026-11-24" };
const keys = Object.keys(base), strings = new Set();
function perms(a) { return a.length <= 1 ? [a] : a.flatMap((x, i) => perms(a.slice(0, i).concat(a.slice(i + 1))).map((p) => [x].concat(p))); }
for (const p of perms(keys)) strings.add(V.canonical("index", Object.fromEntries(p.map((k) => [k, base[k]]))).string);
check(`index: all ${perms(keys).length} orderings give one canonical string`, strings.size === 1, [...strings].slice(0, 2));
const c = V.canonical("index", base);
check("index: schema order, defaults removed, values trimmed", c.string === "as_of=2026-11-24&class=stablecoin&band=low&status=rated&q=aur&sort=-severity", c.string);
check("index: equal() treats reordered and defaulted filters as one view", V.equal("index", { band: "low", sort: "rank" }, { cohort: "fungible", band: "low" }), null);
const t = V.canonical("index", { page: "3", compare: "ast_x", view: "vw_1", band: "low" });
check("index: transient keys (page, compare tray, view) vanish silently", t.string === "band=low" && t.dropped.length === 0, t);
const d = V.canonical("index", { band: "purple", chain: "ethereum", as_of: "yesterday", q: "x".repeat(81) });
check("index: unknown and invalid keys dropped and listed", plain(d.dropped).map((x) => x.key + ":" + x.reason).sort().join(" ") === "as_of:invalid band:invalid chain:unknown q:invalid" && d.string === "", d.dropped);

// Compare: order kept, duplicates and bad ids dropped, at most four.
const [a1, a2, a3] = F.ids;
const cc = V.canonical("compare", { ids: [a3, a1, a3, "ast_bad", a2].join(","), as_of: "2026-12-01" });
check("compare: pick order kept, duplicates removed, invalid id listed", plain(cc.params.ids).join() === [a3, a1, a2].join() && cc.dropped.some((x) => x.reason === "invalid" && x.value === "ast_bad"), cc);
const many = V.canonical("compare", { ids: Array.from({ length: 6 }, (_, i) => "ast_" + String(i).repeat(26)).join(",") });
check("compare: more than four is trimmed and said", many.params.ids.length === 4 && many.dropped.some((x) => x.reason === "too_many"), many.dropped);
check("compare: order matters for equality", !V.equal("compare", { ids: [a1, a2].join(",") }, { ids: [a2, a1].join(",") }), null);

// href round-trips through the URL.
for (const [k, p] of [["index", base], ["compare", { ids: [a1, a2].join(","), as_of: "2026-12-01" }]]) {
  const h = V.href(k, p), back = V.fromSearch(k, h.split("?")[1]);
  check(`${k}: href → URL → params is the same view`, V.equal(k, p, back) && h.startsWith(V.SCHEMAS[k].path), [h, back]);
}

// Migration and open().
const old = F.views.find((v) => v.id === "vw_old"), o = V.open("index", old);
check("migration v1→v2: rating_band→band, severity_desc→-severity, notes for each", o.href === "/research/?band=elevated&sort=-severity" && o.notes.length === 2, o);
check("migration: unknown 'chain' dropped and listed", o.dropped.length === 1 && o.dropped[0].key === "chain", o.dropped);
const pinned = V.open("index", F.views.find((v) => v.id === "vw_pinned"));
check("open: pinned view carries its as_of", pinned.href === "/research/?as_of=2026-11-24&band=moderate", pinned.href);
check("open: live view never carries an as_of", V.open("index", { params: { band: "low", as_of: "2026-11-24" }, pin_mode: "live", params_schema_version: 2 }).href === "/research/?band=low", null);
check("open: a newer schema than the client is said, not guessed", V.migrate("index", {}, 9).notes.length === 1, null);
let threw = false; try { V.canonical("nope", {}); } catch (e) { threw = true; }
check("unknown kind throws (no silent default screen)", threw, null);

// Fixtures and client rules.
check("fixture: one view per state (live, pinned, old schema, not retained, compare)", ["vw_low", "vw_pinned", "vw_old", "vw_gone", "vw_cmp"].every((id) => F.views.some((v) => v.id === id)), null);
check("fixture: views hold only names and parameters (no rows, ratings or personal data)", F.views.every((v) => !("rows" in v) && !("rating" in v) && !/@|0x[0-9a-f]{10}/i.test(JSON.stringify(v))), null);
check(`fixture: changes count computed from the two research snapshots (${F.changedRows})`, F.changedRows > 0 && F.changes.changed_rows === F.changedRows, F.changedRows);
const src = js("view-state.js") + js("views-menu.js") + js("views-list.js");
check("views client never writes browser storage", !/localStorage|sessionStorage|indexedDB|document\.cookie\s*=/.test(src), null);
check("views client calls only /api/v1/views with the session", [...src.matchAll(/"(\/api\/[^"]*)"/g)].every((m) => m[1].startsWith("/api/v1/views")) && /credentials: "include"/.test(src), null);
check("view-state.js is pure (no fetch, no DOM)", !/fetch\(|document\.|location\./.test(js("view-state.js")), null);

/* ---------- #233: watchlist, portfolio, incident queue, review queue ---------- */
const { parseIncidentQuery, parseItemQuery } = await import("../worker/lib/reviewer-list.js");
const { TEMPLATES } = await import("../worker/lib/scenarios.js");
const LKT = "lkt_" + "0123456789abcdef".repeat(2);
const SAMPLES = {
  watchlist: { list: "awl_demo_core", band: "high,low", status: "withheld,rated", as_of: "2026-12-01" },
  portfolio: { id: "prt_demo_1", run: LKT, scenario: "peg_loss", asset_id: a1, discount: "0.05" },
  incident_queue: { status: "reopened,open", severity: "critical,warning", subject_type: "protocol,asset", class: "stablecoin",
    attribution: "unavailable,partial", assignee: "u_rev", min_age_ms: "3600000", sort: "-severity" },
  review_queue: { type: "override_expiring,evidence_review_due", state: "resolved,open", subject_id: "ast_q1", holder: "me", overdue: "true", sort: "due" },
};
for (const [kind, sample] of Object.entries(SAMPLES)) {
  check(`${kind}: schema is registered with a path`, !!V.SCHEMAS[kind] && /^\/research\//.test(V.SCHEMAS[kind].path), kind);
  const ks = Object.keys(sample), seen = new Set();
  for (const p of perms(ks)) {
    // Reverse each set value too: equal filters in another order.
    seen.add(V.canonical(kind, Object.fromEntries(p.map((k) => [k, /,/.test(sample[k]) ? sample[k].split(",").reverse().join(",") : sample[k]]))).string);
  }
  check(`${kind}: all ${perms(ks).length} key orderings (and reversed set values) give one canonical string`, seen.size === 1, [...seen].slice(0, 2));
  const h = V.href(kind, sample), back = V.fromSearch(kind, h.split("?")[1]);
  check(`${kind}: href → URL → params is the same view`, V.equal(kind, sample, back) && h.startsWith(V.SCHEMAS[kind].path), h);
  const d = V.canonical(kind, { ...sample, chain: "ethereum", view: "vw_1" });
  check(`${kind}: an unknown key is dropped and listed; a transient key vanishes silently`,
    d.dropped.length === 1 && d.dropped[0].key === "chain" && !/view=/.test(d.string), d.dropped);
}
{
  const c = V.canonical("incident_queue", { status: "open,open,bogus,acknowledged", sort: "-opened_at" });
  check("set filter: sorted, de-duplicated, invalid member dropped and listed, default sort removed",
    c.string === "status=acknowledged,open" && c.dropped.length === 1 && c.dropped[0].value === "bogus", c);
  check("review queue: the default state set (open, claimed) is removed in any order",
    V.canonical("review_queue", { state: "claimed,open" }).string === "" && V.canonical("review_queue", { state: "open" }).string === "state=open");
  // The queue schemas say exactly what the list handlers accept.
  for (const [kind, parse] of [["incident_queue", parseIncidentQuery], ["review_queue", parseItemQuery]]) {
    const sch = V.SCHEMAS[kind];
    const str = V.canonical(kind, SAMPLES[kind]).string;
    const r = parse(new URLSearchParams(str));
    check(`${kind}: the canonical view string is accepted by the list handler's parser`, r.ok, { str, r });
    const each = Object.entries(sch.keys).flatMap(([k, spec]) => (spec.values || []).map((v) => [k, v]));
    const refused = each.filter(([k, v]) => !parse(new URLSearchParams([[k, v]])).ok);
    check(`${kind}: every listed value of every key is accepted by the parser`, refused.length === 0, refused);
    check(`${kind}: transient keys are the paging parameters (limit, cursor)`,
      ["limit", "cursor"].every((k) => sch.transient.includes(k)) && parse(new URLSearchParams("limit=5")).ok);
    check(`${kind}: a key the parser refuses is not in the schema`,
      !parse(new URLSearchParams("chain=x")).ok && !("chain" in sch.keys));
    const pinned = V.open(kind, { params: { sort: sch.keys.sort.values[1] }, pin_mode: "pinned", pinned_as_of: "2026-12-01", params_schema_version: 1 });
    check(`${kind}: a work queue has no pin; a view saved as pinned opens live and says so`,
      sch.pin === null && !/as_of/.test(pinned.href) && pinned.notes.length === 1, pinned);
  }
}
{
  const page = js("portfolio-analysis.js");
  const passed = JSON.parse((page.match(/\[("scenario"[^\]]*)\]\.forEach/) || [, "[]"])[0].replace(/\.forEach$/, ""));
  const keys = Object.keys(V.SCHEMAS.portfolio.keys);
  check("portfolio: the schema holds the id, the pin and exactly the parameters the page passes to the analysis API",
    JSON.stringify(keys.filter((k) => k !== "id" && k !== "run")) === JSON.stringify(passed), { keys, passed });
  check("portfolio: scenario values are the engine's template ids",
    JSON.stringify(V.SCHEMAS.portfolio.keys.scenario.values) === JSON.stringify(TEMPLATES.map((t) => t.id)));
  const base = { params: { id: "prt_demo_1", scenario: "peg_loss", run: LKT }, params_schema_version: 1 };
  const pin = V.open("portfolio", { ...base, pin_mode: "pinned", pinned_snapshot_id: LKT.replace("0", "f"), pinned_as_of: "2026-12-01" });
  check("portfolio pinned: pinned to the stored look-through run (lkt_…), not to a date",
    V.SCHEMAS.portfolio.pin.key === "run" && pin.params.run === LKT.replace("0", "f") && !/as_of/.test(pin.href), pin);
  const live = V.open("portfolio", { ...base, pin_mode: "live" });
  check("portfolio live: no run, so the screen shows the latest run", live.href === "/research/portfolio/?id=prt_demo_1&scenario=peg_loss", live.href);
  check("portfolio: a run id that is not a look-through id is dropped and listed",
    V.canonical("portfolio", { id: "prt_demo_1", run: "snap_2026" }).dropped[0].key === "run");
  const wl = V.open("watchlist", { params: { list: "awl_demo_core" }, pin_mode: "pinned", pinned_as_of: "2026-11-24", params_schema_version: 1 });
  check("watchlist pinned: carries the research snapshot date", wl.href === "/research/watchlists/?list=awl_demo_core&as_of=2026-11-24", wl.href);
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
