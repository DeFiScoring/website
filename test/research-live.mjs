/* Research pages, live mode, against the real /api/v1 handlers (#217, #218, #220).
 *
 * assets/js/research-source.js + research-live.js are loaded as the browser loads
 * them; fetch is routed to handleV1 over the repository migrations and the seeded
 * synthetic world of test/lib/v1-world.mjs, plus one risk snapshot published for a
 * ranked asset. Nothing is fetched from the network and nothing here is a rating.
 *
 * Checks: values, order and counts equal what the handlers serve; a body that is
 * not a v1 envelope is "unavailable", never empty; routes that are not served are
 * never requested; no demo asset appears in live mode.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";
import { T } from "./lib/v1-world.mjs";
import { researchLiveWorld } from "./lib/research-live-world.mjs";
import { handleV1, V1_ROUTES } from "../worker/handlers/v1/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 900)));
}
const src = (f) => fs.readFileSync(path.join(root, "assets/js", f), "utf8");

const { w, pub, CLOCK } = await researchLiveWorld();
check("fixture: one synthetic rating is published", pub.state === "published", pub);

// ── the browser modules over the handlers ──────────────────────────────────────
function browser({ tamper = null, clock = CLOCK, db = w.db, staleAfterSeconds, module = true } = {}) {
  const calls = [];
  const box = { URLSearchParams, AbortController, setTimeout, clearTimeout, console, DEFI_RESEARCH_LIVE: true };
  box.window = box;
  box.addEventListener = () => {};
  box.fetch = async (url) => {
    calls.push(url);
    let res = String(url).startsWith("/api/v1/")
      ? await handleV1(new Request("https://live.invalid" + url), { HEALTH_DB: db }, { now: () => clock, staleAfterSeconds })
      : new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } });
    if (tamper) res = (await tamper(url, res)) || res;
    return res;
  };
  // The loader's <script>: runs the file it names, as the browser would.
  box.document = { createElement: () => ({}), querySelector: () => null, head: { appendChild(s) {
    calls.push("script:" + s.src);
    queueMicrotask(() => { if (!module) return s.onerror(); vm.runInContext(src(path.basename(s.src)), box); s.onload(); });
  } } };
  vm.createContext(box);
  vm.runInContext(src("research-source.js"), box);
  return { SRC: box.DefiResearchSource, calls };
}
const get = async (p) => (await handleV1(new Request("https://live.invalid/api/v1" + p), { HEALTH_DB: w.db }, { now: () => CLOCK })).json();
const plain = (x) => JSON.parse(JSON.stringify(x));

// ── index ──────────────────────────────────────────────────────────────────────
const served = await get("/rankings/fungible?include=all&limit=500");
const snap = served.meta.coverage.snapshot;
{
  const { SRC, calls } = browser();
  const a = plain(await SRC.rankings({}));
  check("index: the live answer has rows and a snapshot, and is not demo", a.ok && !a.demo && a.rows.length === served.data.length && a.snapshot.id === snap.snapshot_id, a);
  check("index: rows keep the served order, identifiers and ranks",
    JSON.stringify(a.rows.map((r) => [r.asset_id, r.rank])) === JSON.stringify(served.data.map((r) => [r.subject.subject_id, r.rank_status === "ranked" ? r.rank : null])), a.rows);
  check("index: capitalization is the served decimal string, never recomputed",
    a.rows.every((r, i) => r.cap_usd === served.data[i].circulating_market_cap.value && (r.cap_usd === null || typeof r.cap_usd === "string")), a.rows);
  const obs = Date.parse(a.rows[0].cap_as_of);
  check("index: a capitalization is dated by its inputs' observation time, not the publication time", obs === T - 3600e3, a.rows[0]);
  const held = a.rows.find((r) => r.asset_id === w.withheld);
  check("index: a withheld row stays listed with its reason and no number", held && held.rank === null && held.cap_usd === null && held.rank_reason === "conflicting-sources", held);
  check("index: names and tickers come from the registry", a.rows.every((r) => /^PL\d$/.test(r.symbol)), a.rows.map((r) => r.symbol));
  check("index: every row says its rating is not in this list, with no number", a.rows.every((r) => r.rating.value === null && r.rating.withheld_reason === "rating_not_in_rankings"), a.rows[0].rating);
  check("index: the universe is the served denominator", a.snapshot.universe_count === snap.universe.ranked && a.snapshot.catalogue_count === snap.universe.catalogued, a.snapshot);
  check("index: catalogue coverage is not relabelled as a rated share", a.snapshot.coverage.cap_weighted === null && a.snapshot.coverage.entities_rated === null, a.snapshot.coverage);
  check("index: the tie policy states distinct ranks, as the server publishes", snap.tie_policy.equal_values === "distinct-ranks" && /distinct ranks/.test(a.snapshot.tie_policy) && !/shares a rank/.test(a.snapshot.tie_policy), a.snapshot.tie_policy);
  check("index: only served routes are requested, and no fixture", calls.filter((c) => !c.startsWith("script:")).every((c) => /^\/api\/v1\/(rankings\/fungible(\/snapshots)?|assets)(\?|$)/.test(c)), calls);
  check("index: a text search filters the whole snapshot", plain(await SRC.rankings({ q: a.rows[2].symbol })).rows.map((r) => r.asset_id).join() === a.rows[2].asset_id);
  const day = snap.snapshot_at.slice(0, 10);
  check("index: a date selects the snapshot taken during that day, asking for the end of it", plain(await SRC.rankings({ as_of: day })).snapshot.id === snap.snapshot_id
    && calls.some((c) => decodeURIComponent(c).includes("as_of=" + day + "T23:59:59.999Z")), calls);
  const early = await SRC.rankings({ as_of: "2026-01-01" });
  check("index: a date before the first snapshot is not found, with the dates that exist, never current data", !early.ok && early.reason === "not-found" && early.snapshots[0] === day, early);
  check("index: a malformed date is not found", (await SRC.rankings({ as_of: "yesterday" })).reason === "not-found");
  const none = await SRC.rankings({ cohort: "nft" });
  check("index: a cohort with no published snapshot says so", none.reason === "not-found" && /No snapshot has been published/.test(none.message), none);
}
{
  // Paging: the server hands out one row at a time; the page still gets the whole snapshot.
  const { SRC, calls } = browser({ tamper: async (url) => {
    if (!/\/rankings\/fungible\?/.test(url)) return null;
    const u = new URL("https://live.invalid" + url); u.searchParams.set("limit", "1");
    return handleV1(new Request(u), { HEALTH_DB: w.db }, { now: () => CLOCK });
  } });
  const a = await SRC.rankings({});
  check("index: links.next is followed to the end of one snapshot", a.ok && a.total === served.data.length && calls.filter((c) => /cursor=/.test(c)).length === served.data.length - 1, calls);
}
{
  const { SRC } = browser({ staleAfterSeconds: 60 });
  check("index: the server's stale status reaches the page", (await SRC.rankings({})).stale === true);
  check("index: without a stale status none is claimed", (await browser().SRC.rankings({})).stale === false);
}

// ── failures are failures ───────────────────────────────────────────────────────
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const FAULTS = {
  "HTML with status 200": () => new Response("<!doctype html><title>Home</title>", { status: 200, headers: { "content-type": "text/html" } }),
  "JSON without the envelope": () => json({ rows: [], snapshot: {} }),
  "an envelope without meta": () => json({ data: [], status: "populated", links: {} }),
  "an envelope whose data is null": () => json({ data: null, meta: { schema_version: "1.0.0", as_of: null, generated_at: null }, status: "populated", links: { self: "" } }),
  "a status of unavailable": () => json({ data: [], meta: { schema_version: "1.0.0", as_of: null, generated_at: null }, status: "unavailable", links: { self: "" } }),
  "an untyped 404": () => json({ error: "nope" }, 404),
  "a 503": () => json({}, 503),
  "a 429": () => json({ data: { error: { code: "rate_limited", message: "slow down" } }, meta: {}, status: "error" }, 429),
  "a network failure": () => { throw new TypeError("failed to fetch"); },
};
for (const [name, fault] of Object.entries(FAULTS)) {
  const { SRC } = browser({ tamper: async () => fault() });
  const r = await SRC.rankings({}), d = await SRC.asset(w.ranked), g = await SRC.rating(w.ranked, pub.snapshot_id);
  check(`failure: ${name} is unavailable on the index, asset and rating`, [r, d, g].every((x) => x.ok === false && x.reason === "unavailable"), [r, d, g].map((x) => x.reason));
}
{
  const { SRC } = browser({ tamper: async (url) => (/^\/api\/v1\/assets\?/.test(url) ? json({}, 503) : null) });
  const a = await SRC.rankings({});
  check("failure: without the registry the ranks still stand and the missing names are stated", a.ok && a.rows.every((r) => r.name === "Name not available") && /Names could not be loaded/.test(a.snapshot.universe_note), a.rows && a.rows[0]);
  const b = await browser({ module: false }).SRC.rankings({});
  check("failure: if the live module cannot load the page is unavailable, not demo data", b.ok === false && b.reason === "unavailable", b);
}

// ── asset ──────────────────────────────────────────────────────────────────────
{
  const { SRC, calls } = browser();
  const a = plain(await SRC.asset(w.ranked));
  const cap = (await get(`/assets/${w.ranked}/capitalization`)).data, ev = (await get(`/assets/${w.ranked}/evidence`)).data;
  check("asset: rank and capitalization equal the capitalization read", a.ok && a.snapshot.rank === cap.rank && a.snapshot.cap_usd === cap.circulating_market_cap.value, a);
  check("asset: the rating equals the published item, value and all", ev.snapshot.rating.value != null && a.snapshot.rating.value === ev.snapshot.rating.value && a.snapshot.rating.band === ev.snapshot.rating.band
    && a.snapshot.snapshot_id === pub.snapshot_id && a.snapshot.model_version === ev.snapshot.model_version, [a.snapshot.rating, ev.snapshot.rating]);
  check("asset: the rank keeps its own date beside the rating's", a.snapshot.rank_as_of === cap.effective_at && a.snapshot.as_of === ev.snapshot.as_of && a.snapshot.rank_as_of !== a.snapshot.as_of);
  check("asset: every published dimension is shown with its severity and no invented contribution",
    a.snapshot.dimensions.length === ev.snapshot.dimensions.length && a.snapshot.dimensions.every((d, i) => d.severity === ev.snapshot.dimensions[i].severity && d.contribution === null && d.features.length > 0), a.snapshot.dimensions);
  check("asset: dimensions and evidence are passed on exactly as served, so the export reads the same record",
    JSON.stringify(a.snapshot.dimensions) === JSON.stringify(ev.snapshot.dimensions) && JSON.stringify(a.snapshot.evidence) === JSON.stringify(ev.snapshot.evidence));
  for (const f of ["json", "csv"]) {
    const r = await handleV1(new Request("https://live.invalid" + a.export_links[f]), { HEALTH_DB: w.db }, { now: () => CLOCK });
    const text = await r.text();
    check(`asset: the ${f} download is served as a file for the snapshot on the page`, r.status === 200 && /attachment/.test(r.headers.get("content-disposition")) && text.includes(pub.snapshot_id) && /withheld_under_licence/.test(text), text.slice(0, 200));
  }
  check("asset: the issuer is the registry entity", a.asset.issuer.entity_id === w.E && a.asset.issuer.name.length > 0, a.asset.issuer);
  check("asset: the timeline says it is not available rather than empty", /not available/.test(a.timeline.unavailable), a.timeline);
  check("asset: only served routes are requested", calls.filter((c) => !c.startsWith("script:")).every((c) => {
    const p = c.split("?")[0]; return V1_ROUTES.some((r) => new RegExp("^" + r.path.replace(/\{[^}]+\}/g, "[^/]+") + "$").test(p)); }), calls);

  const un = plain(await SRC.asset(served.data[1].subject.subject_id));
  check("asset: a ranked asset with no published rating shows its cap and no score", un.ok && un.snapshot.cap_usd && un.snapshot.rating.value === null && un.snapshot.rating.withheld_reason === "rating_not_published" && !un.export_links.json && !un.snapshot.dimensions.length, un.snapshot);
  const held = plain(await SRC.asset(w.withheld));
  check("asset: a withheld asset has no rank or cap and keeps the reason", held.ok && held.snapshot.rank === null && held.snapshot.cap_usd === null && held.snapshot.rank_reason === "conflicting-sources", held.snapshot);
  const tomb = plain(await SRC.asset(w.tomb));
  check("asset: a retired identifier is a tombstone with its successor, not a 404", tomb.ok && tomb.asset.lifecycle.status === "tombstoned" && /^ast_/.test(tomb.asset.lifecycle.successor_id) && tomb.snapshot === null, tomb.asset);
  const gone = await SRC.asset("ast_00000000000000000000000000");
  check("asset: an unknown identifier is not found", gone.ok === false && gone.reason === "not-found", gone);
  const past = plain(await SRC.asset(w.ranked, snap.snapshot_at.slice(0, 10)));
  check("asset: a past date before the rating shows the cap of that day and no later rating", past.ok && past.snapshot.cap_usd === cap.circulating_market_cap.value && past.snapshot.rating.value === null, past.snapshot);
  const before = await SRC.asset(w.ranked, "2026-10-20");
  check("asset: a date before any snapshot is not found, never current data", before.ok === false && before.reason === "not-found", before);
}

// ── ticker, rating permalink, routes that are not served ───────────────────────
{
  const { SRC, calls } = browser();
  const one = await SRC.bySymbol("PL0");
  check("ticker: resolves through the registry", one.length === 1 && one[0].asset_id === w.ranked, one);
  const demo = JSON.parse(fs.readFileSync(path.join(root, "assets/fixtures/research/rankings-fungible-2026-12-01.json"), "utf8")).rows[0].symbol;
  check("ticker: a demo ticker finds nothing in live mode", (await SRC.bySymbol(demo)).length === 0);

  const r = plain(await SRC.rating(w.ranked, pub.snapshot_id));
  check("rating: the permalink shows the rating of the named snapshot", r.ok && !r.demo && r.snapshot.snapshot_id === pub.snapshot_id && r.snapshot.rating.value != null, r);
  const miss = await SRC.rating(w.ranked, "f".repeat(64));
  check("rating: another snapshot is not found and lists the published ones", miss.reason === "not-found" && miss.snapshots.length === 1 && miss.snapshots[0].snapshot_id === pub.snapshot_id, miss);
  check("rating: a demo snapshot id is not found, not an outage", (await SRC.rating(w.ranked, "ds-demo-2026-12-01")).reason === "not-found");

  const n = calls.length;
  const un = [await SRC.compare([w.ranked, w.withheld]), await SRC.peers(w.ranked), await SRC.changelog({}), await SRC.licences()];
  check("not served: compare, peers, changelog and licences say so without a request", un.every((x) => x.ok === false && x.reason === "unavailable" && /not available from the live service yet/.test(x.message)) && calls.length === n, un);
}

// ── NFT: an indicative value is never a market cap ────────────────────────────
{
  const id = "col_00000000000000000000000001";
  const nft = plain(served);
  Object.assign(nft.meta.coverage.snapshot, { cohort: "nft", measure: "indicative_value" });
  nft.data = [{ ...nft.data[0], subject: { subject_type: "nft_collection", subject_id: id }, indicative_value: { value: "1200000", unit: "USD", reason: null, measure: "indicative", label: "Indicative (floor × eligible supply), not market cap" } }];
  delete nft.data[0].circulating_market_cap;
  const { SRC } = browser({ tamper: async (url) => (/rankings\/nft\/snapshots/.test(url) ? json(await get("/rankings/fungible/snapshots")) : /rankings\/nft/.test(url) ? json(nft) : null) });
  const row = plain(await SRC.rankings({ cohort: "nft" })).rows[0];
  check("nft: an indicative value is never put in the capitalization field", row.cap_usd === null && row.indicative_usd === "1200000" && /not market cap/.test(row.indicative_label), row);
}

// ── default pages ───────────────────────────────────────────────────────────────
{
  const { SRC, calls } = browser();
  SRC.mode();
  check("default: the live module is not fetched until a live answer is asked for", calls.length === 0, calls);
  const files = fs.readdirSync(path.join(root, "research"), { recursive: true }).filter((f) => f.endsWith(".html"));
  check("default: no research page turns live mode on or loads the live module", files.length > 5 && files.every((f) => !/DEFI_RESEARCH_LIVE|research-live\.js/.test(fs.readFileSync(path.join(root, "research", f), "utf8"))));
}

suiteResult(checked - failed, failed);
