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

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
