/* Live mode of the research pages' data source (#217, #218, #220, #222).
 *
 * assets/js/research-source.js + research-live.js read the served /api/v1
 * through assets/js/api-client.js. Every answer here comes from the real
 * handlers (test/lib/research-live-world.mjs); faults replace one response.
 * Checked: the pages' shapes are filled from the envelope, no figure is
 * changed or invented, a partial read is never shown as a whole list, and
 * what the API does not serve is reported as missing with no fixture read.
 * Synthetic and offline. Standalone: `node test/research-live.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";
import { buildResearchLive } from "./lib/research-live-world.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const W = await buildResearchLive();
const src = (f) => fs.readFileSync(path.join(root, "assets/js", f), "utf8");

// A page: the scripts in a fresh context, its fetch served by the handlers.
// fault(path) may return { status, text } to replace one answer.
function page({ rated = false, fault, live = true } = {}) {
  const seen = [];
  const fetch = async (u) => {
    const p = String(u).replace("https://research.example", "");
    seen.push(p);
    const f = fault && fault(p);
    const a = f ? { headers: { "content-type": "application/json" }, ...f } : await W.answer(p, { rated });
    return new Response(a.text, { status: a.status, headers: a.headers });
  };
  const box = { fetch, URLSearchParams, URL, AbortController, setTimeout, clearTimeout, Response, console };
  box.window = box;
  box.DEFI_RESEARCH_LIVE = live;
  box.DEFI_API_BASE = "https://research.example";
  vm.createContext(box);
  for (const f of ["api-client.js", "research-live.js", "research-source.js"]) vm.runInContext(src(f), box);
  return { S: box.DefiResearchSource, seen };
}
const Q = (o = {}) => ({ cohort: "fungible", sort: "rank", page: 1, ...o });
const served = JSON.parse((await W.answer("/api/v1/rankings/fungible?include=all&limit=500")).text);
const plain = (v) => JSON.parse(JSON.stringify(v));

// ── index ────────────────────────────────────────────────────────────────────
{
  const { S, seen } = page();
  const a = await S.rankings(Q());
  check("index: a live answer with rows and a snapshot, not demo", a.ok && a.demo === false && a.rows.length > 0 && !!a.snapshot.id, a);
  check("index: every served row is listed once, in the served order", JSON.stringify(plain(a.rows.map((r) => r.asset_id))) === JSON.stringify(served.data.map((r) => r.subject.subject_id)) && a.total === served.data.length, a.rows);
  check("index: ranks are the served ranks", a.rows.every((r, i) => r.rank === served.data[i].rank));
  check("index: capitalizations are the served decimals, only trailing zeros dropped",
    a.rows.every((r, i) => { const v = served.data[i].circulating_market_cap.value; return v == null ? r.cap_usd === null : /^\d+(\.\d*[1-9])?$/.test(r.cap_usd) && Number(r.cap_usd) === Number(v); }), a.rows);
  const un = a.rows.filter((r) => r.rank == null);
  check("index: an unranked row keeps its place and a reason, with no value", un.length > 0 && un.every((r) => r.rank_reason && r.cap_usd === null && r.cap_as_of === null), un);
  check("index: no row carries a rating, and none is implied", a.rows.every((r) => r.rating === null) && a.snapshot.coverage.entities_rated === null && a.snapshot.model_version === null);
  const u = served.meta.coverage.snapshot.universe;
  check("index: ranked and catalogued counts are the API's", a.snapshot.universe_count === u.ranked && a.snapshot.universe_note.includes(`${u.ranked} ranked of ${u.catalogued} catalogued`), a.snapshot);
  check("index: names come from the directory as recorded for the snapshot", a.rows.some((r) => r.symbol === "PL0") && seen.some((p) => p.startsWith("/api/v1/assets?") && p.includes("as_of=2026-11-02")), seen);
  check("index: NFT is not offered as a capitalization ranking", !a.cohorts.some((c) => c.id === "nft"));
  const nft = await S.rankings(Q({ cohort: "nft" }));
  check("index: asked for NFT, it says the measure is not a market capitalization", !nft.ok && nft.reason === "not-found" && /indicative value/.test(nft.message), nft);
  const hit = await S.rankings(Q({ q: "pl1" }));
  check("index: search runs over the whole snapshot", hit.ok && hit.total === 1 && hit.rows[0].symbol === "PL1" && hit.unfiltered === a.total, hit);
  check("index: a name sort does not touch ranks", (await S.rankings(Q({ sort: "-rank" }))).rows.filter((r) => r.rank != null).map((r) => r.rank).join() === a.rows.filter((r) => r.rank != null).map((r) => r.rank).reverse().join());
  for (const q of [{ band: "low" }, { status: "rated" }, { sort: "severity" }]) {
    const r = await S.rankings(Q(q));
    check(`index: ${JSON.stringify(q)} is refused, not answered with an empty or unsorted list`, !r.ok && /carries none/.test(r.message), r);
  }
  const old = await S.rankings(Q({ as_of: "2020-01-01" }));
  check("index: a date before the first snapshot is not found, with the dates there are", !old.ok && old.reason === "not-found" && old.snapshots.length === 1, old);
  const later = await S.rankings(Q({ as_of: "2026-11-20" }));
  check("index: a later date resolves to the snapshot then in force, and says so", later.ok && later.snapshot.as_of.startsWith("2026-11-02") && later.requested_as_of === "2026-11-20", later);
  check("index: a cohort with no snapshot is not found, not an outage", (await S.rankings(Q({ cohort: "rwa" }))).reason === "not-found");
  check("index: no fixture file was read", !seen.some((p) => p.includes("/fixtures/")), seen);
}

// ── index: paging and faults ─────────────────────────────────────────────────
{
  const byTwo = (p) => p.startsWith("/api/v1/rankings/fungible?") ? p.replace("limit=500", "limit=2") : p;
  const seen = [];
  const { S } = page();
  const box = S; // whole read, for comparison
  const whole = await box.rankings(Q());
  // The same page over a server that pages by two: patch the size in the source.
  const small = src("research-live.js").replace("ROWS_PER_READ = 500", "ROWS_PER_READ = 2").replace("NAMES_PER_READ = 200", "NAMES_PER_READ = 3");
  const run = async (fault) => {
    const ctx = { URLSearchParams, URL, AbortController, setTimeout, clearTimeout, Response, DEFI_RESEARCH_LIVE: true, DEFI_API_BASE: "https://research.example",
      fetch: async (u) => { const p = String(u).replace("https://research.example", ""); seen.push(p); const f = fault && fault(p); const a = f || await W.answer(p); return new Response(typeof f === "string" ? f : a.text, { status: a.status || 200, headers: a.headers || { "content-type": "application/json" } }); } };
    ctx.window = ctx; vm.createContext(ctx);
    vm.runInContext(src("api-client.js"), ctx); vm.runInContext(small, ctx); vm.runInContext(src("research-source.js"), ctx);
    return ctx.DefiResearchSource.rankings(Q());
  };
  const paged = await run();
  check("paging: pages of two give the same list as one read", paged.ok && JSON.stringify(paged.rows) === JSON.stringify(whole.rows) && seen.filter((p) => p.startsWith("/api/v1/rankings/fungible?")).length >= 3, { paged, seen });
  let n = 0;
  const cut = await run((p) => (byTwo(p) !== p || /rankings\/fungible\?/.test(p)) && ++n === 2 ? { status: 503, text: "{}" } : null);
  check("paging: a failed second page makes the list unavailable, not short", !cut.ok && cut.reason === "unavailable" && !cut.rows, cut);
  n = 0;
  const first = JSON.parse((await W.answer("/api/v1/rankings/fungible?include=all&limit=2")).text);
  const swapped = JSON.parse(JSON.stringify(first)); swapped.meta.coverage.snapshot.snapshot_id = "rsn:other";
  const mixed = await run((p) => /rankings\/fungible\?/.test(p) && ++n === 2 ? { status: 200, text: JSON.stringify(swapped) } : null);
  check("paging: rows of two snapshots are never joined", !mixed.ok && mixed.reason === "unavailable", mixed);
  const looped = await run((p) => /rankings\/fungible\?/.test(p) ? { status: 200, text: JSON.stringify(first) } : null);
  check("paging: a list that never ends stops as unavailable", !looped.ok && looped.reason === "unavailable", looped);
}
for (const [label, status, text] of [["503", 503, "{}"], ["429", 429, "{}"], ["malformed JSON", 200, '{"data":'], ["the older proposed shape", 200, '{"snapshot":{},"rows":[]}'], ["HTML instead of JSON", 200, "<!doctype html>"]]) {
  const { S, seen } = page({ fault: () => ({ status, text }) });
  const r = await S.rankings(Q()), a = await S.asset(W.ranked, null);
  check(`fault ${label}: index and asset are unavailable, with no rows and no fixture`, !r.ok && r.reason === "unavailable" && !a.ok && a.reason === "unavailable" && !seen.some((p) => p.includes("fixtures")), { r, a });
}
{
  const { S } = page({ fault: (p) => p.startsWith("/api/v1/assets?") ? { status: 503, text: "{}" } : null });
  const r = await S.rankings(Q());
  check("directory down: ranks stay, assets are shown by identifier, and the page says why", r.ok && r.rows.every((x) => x.name === x.asset_id) && /Names could not be loaded/.test(r.snapshot.universe_note), r);
}

// ── asset ────────────────────────────────────────────────────────────────────
{
  const { S, seen } = page();
  const a = await S.asset(W.ranked, null);
  check("asset: rank and capitalization match the capitalization record", a.ok && a.snapshot.rank === 1 && a.snapshot.cap_usd === "10500000" && a.snapshot.rank_as_of === "2026-11-02T00:00:00.000Z", a);
  check("asset: with no published rating there is no rating, band or export", a.snapshot.rating_published === false && a.snapshot.rating.value === null && !a.snapshot.rating.band && a.export_urls === null, a.snapshot);
  check("asset: the timeline says it is incomplete", a.timeline.complete === false);
  check("asset: the issuer link is kept", !!a.asset.issuer && /^ent_/.test(a.asset.issuer.entity_id), a.asset);
  const w = await S.asset(W.withheld, null);
  check("asset: a withheld capitalization has a reason and no value", w.ok && w.snapshot.rank === null && w.snapshot.cap_usd === null && !!w.snapshot.rank_reason, w.snapshot);
  const t = await S.asset(W.tomb, null);
  check("asset: a retired identifier names its successor and shows no figure", t.ok && t.asset.lifecycle.status === "tombstoned" && /^ast_/.test(t.asset.lifecycle.successor_id) && t.snapshot === null, t);
  const c = await S.asset(W.B, null);
  check("asset: accepted corrections are listed", c.ok && c.timeline.events.length === 1 && c.timeline.events[0].type === "correction" && /ticker/.test(c.timeline.events[0].summary), c.timeline);
  const none = await S.asset("ast_" + "0".repeat(26), null);
  check("asset: an unknown identifier is not found", !none.ok && none.reason === "not-found", none);
  const sym = await S.asset("PL0", null);
  check("asset: a ticker in place of an id is resolved to candidates, never opened", !sym.ok && sym.candidates.length === 1 && sym.candidates[0].asset_id === W.ranked, sym);
  check("asset: before its first ranking, not found with the dates there are", (await S.asset(W.ranked, "2026-10-20")).reason === "not-found");
  check("asset: no fixture file was read", !seen.some((p) => p.includes("/fixtures/")));
  const lost = await page({ fault: (p) => p.includes("/evidence") ? { status: 500, text: "{}" } : null }).S.asset(W.ranked, null);
  check("asset: a failed rating read is an outage, never \"no rating published\"", !lost.ok && lost.reason === "unavailable", lost);
}

// ── rated asset, rating record and export ────────────────────────────────────
{
  const { S } = page({ rated: true });
  const [oldId, newId] = W.ratingSnapshots;
  const raw = JSON.parse((await W.answer(`/api/v1/assets/${W.ranked}/evidence`, { rated: true })).text).data.snapshot;
  const a = await S.asset(W.ranked, null);
  check("rated: value, band, model and as-of are the published ones", a.ok && raw.rating.value != null && a.snapshot.rating.value === raw.rating.value && a.snapshot.rating.band === raw.rating.band && a.snapshot.model_version === raw.model_version && a.snapshot.as_of === raw.as_of, a);
  check("rated: the rating can be cited: it names its snapshot and model", a.snapshot.rating.snapshot_id === newId && a.snapshot.rating.model_version === raw.model_version, a.snapshot.rating);
  check("rated: the rank stays dated by its own snapshot", a.snapshot.rank === 1 && a.snapshot.rank_as_of !== a.snapshot.as_of);
  check("rated: every dimension keeps its contribution", JSON.stringify(plain(a.snapshot.dimensions.map((d) => [d.key, d.contribution ?? null]))) === JSON.stringify(raw.dimensions.map((d) => [d.key, d.contribution ?? null])));
  const f = a.snapshot.dimensions.flatMap((d) => d.features), lic = f.filter((x) => x.withheld_under_licence);
  check("rated: a value withheld under licence is named as withheld, with no value", lic.length > 0 && lic.every((x) => x.value == null && /^Withheld under licence/.test(x.source)), f);
  const x = await W.answer(a.export_urls.json.replace("https://research.example", ""), { rated: true });
  check("rated: the JSON export link gives this snapshot", x.status === 200 && JSON.parse(x.text).snapshot.snapshot_id === newId && /attachment/.test(x.headers["content-disposition"]), x);
  const csv = await W.answer(a.export_urls.csv.replace("https://research.example", ""), { rated: true });
  check("rated: the CSV export link gives this snapshot", csv.status === 200 && csv.text.includes(newId) && /text\/csv/.test(csv.headers["content-type"]), csv.headers);
  const r = await S.rating(W.ranked, oldId);
  check("rating record: an older snapshot is itself, with the newer one named", r.ok && r.snapshot.snapshot_id === oldId && r.superseded_by.snapshot_id === newId, r);
  const pick = await S.rating(W.ranked, "");
  check("rating record: without a snapshot the reader chooses", pick.reason === "choose" && pick.snapshots[0].snapshot_id === newId, pick);
  check("rating record: an unknown snapshot is not found, never the nearest one", (await S.rating(W.ranked, "0".repeat(64))).reason === "not-found" && (await S.rating(W.ranked, "latest")).reason === "not-found");
}

// ── not served ───────────────────────────────────────────────────────────────
{
  const { S, seen } = page();
  for (const [name, call] of [["peers", () => S.peers(W.ranked)], ["compare", () => S.compare([W.ranked, W.withheld])], ["changelog", () => S.changelog()], ["licences", () => S.licences()]]) {
    const r = await call();
    check(`${name}: reported as not served, with no request and no fixture`, !r.ok && r.reason === "unavailable" && /not served yet/.test(r.message) && seen.length === 0, { r, seen });
  }
}
check("demo mode: research-source.js alone names no API route", !/\/api\/v1/.test(src("research-source.js").replace(/^\s*(\/\/|\*).*$/gm, "")));

suiteResult(checked - failed, failed);
