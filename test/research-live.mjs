// Live source of the research pages (#217, #218, #220) against the real
// /api/v1 handlers over a synthetic database (test/lib/research-live-world.mjs).
//
// The unchanged browser scripts run in a vm; their fetch is answered by
// handleV1. Each negative case breaks one route the way it can really fail:
// refused (401, 403, 429), down (503), an HTML page, no network, a body the
// contract does not allow, a snapshot replaced between two pages. In every one
// the answer must say "unavailable", never "not found", a demo figure or a zero.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";
import { buildLiveWorld, buildEndedWorld, withdrawModel, answer } from "./lib/research-live-world.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const js = (f) => fs.readFileSync(path.join(root, "assets/js", f), "utf8");
const w = await buildLiveWorld();
{ // One ranked asset is deployed on Ethereum, recorded before the snapshot was published.
  const { addDeployment } = await import("../worker/lib/registry.js");
  const { mintId } = await import("../worker/lib/registry-lifecycle.js");
  const at = Date.UTC(2026, 9, 25);
  const d = await addDeployment(w.db, { id: mintId("deployment"), assetId: w.ranked, chainNamespace: "eip155", chainReference: "1", assetNamespace: "erc20", assetReference: "0x" + "d".repeat(40), tokenStandard: "erc20", decimals: 18, validFrom: at },
    { sourceRef: "steward", observedAt: at, recordedAt: at, recordedBy: "steward:fixture", evidenceLocator: "fixture://live" }, { reason: "fixture", eventKey: "live:deployment" });
  if (d.status !== "applied") throw new Error(JSON.stringify(d));
}

// over(path, search) may return a Response, throw, or return null to let the real handler answer.
// `bare` removes the names #1423 puts on ranking rows, so both forms of the API are covered.
function load({ over = () => null, cleared = true, preload = true, bare = false } = {}) {
  const calls = [];
  const fetch = async (u) => {
    const x = new URL(String(u), "https://defiscoring.test");
    calls.push(x.pathname + x.search);
    if (!x.pathname.startsWith("/api/v1/")) throw new Error("live mode read " + x.pathname);
    const r = (await over(x.pathname, x.searchParams)) || await answer(w, x.pathname + x.search, { cleared });
    if (!bare || !/^\/api\/v1\/rankings\/[a-z]+$/.test(x.pathname) || r.status !== 200) return r;
    const b = await r.json();
    b.data.forEach((d) => { for (const k of ["ticker", "display_name", "class", "chains", "null_reasons"]) delete d[k]; });
    return json(200, b);
  };
  const scripts = [];
  const document = { createElement: () => ({ remove() {} }), head: { appendChild(el) { scripts.push(el.src); setTimeout(() => el.onerror(), 0); } } };
  const sb = { window: { DEFI_RESEARCH_LIVE: true, fetch }, fetch, document, URLSearchParams, URL, setTimeout, clearTimeout, AbortController, Headers };
  sb.globalThis = sb.window;
  vm.createContext(sb);
  for (const f of [...(preload ? ["api-client.js", "research-live.js"] : []), "research-source.js"]) vm.runInContext(js(f), sb);
  return { S: sb.window.DefiResearchSource, calls, scripts };
}
const json = (status, body, headers = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const RANK = "/api/v1/rankings/fungible";

// ── Index ───────────────────────────────────────────────────────────────────
{
  const { S, calls } = load({ bare: true });
  const a = await S.rankings({ cohort: "fungible" });
  check("index: answered from the served routes, not demo", a.ok && a.demo === false && S.mode() === "live", a);
  check("index: every row, rank and capitalization is the API's own, in its order",
    JSON.stringify(a.rows.map((r) => [r.asset_id, r.rank])) === JSON.stringify(w.ranks.map((r) => [r.subject.subject_id, r.rank]).concat(a.rows.slice(w.ranks.length).map((r) => [r.asset_id, r.rank]))) &&
    w.ranks.filter((r) => r.rank != null).every((r) => Number(r.circulating_market_cap.value) === Number(a.rows.find((x) => x.asset_id === r.subject.subject_id).cap_usd)), a.rows);
  const held = a.rows.find((r) => r.asset_id === w.withheld);
  check("index: a withheld row keeps its reason and has no figure", held && held.rank === null && held.cap_usd === null && held.cap_status === "unavailable" && /disagree/.test(held.rank_reason), held);
  const ev = (await (await answer(w, `/api/v1/assets/${w.rated}/evidence`)).json()).data.snapshot, mine = a.rows.find((r) => r.asset_id === w.rated).rating;
  check("index: a row's rating is the one on the asset's own record, with its date and model", ev.rating.value != null && mine.value === ev.rating.value && mine.band === ev.rating.band && mine.as_of === ev.rating.as_of && mine.model_version === ev.model_version && mine.snapshot_id === ev.snapshot_id, mine);
  check("index: an asset never rated says so, with no figure, and no filter is off", a.rows.filter((r) => ![w.rated, w.stale].includes(r.asset_id)).every((r) => r.rating.status === "not_published" && r.rating.value === null) &&
    !a.unsupported.some((k) => ["band", "status", "severity"].includes(k)) && !a.notices.some((n) => n.title === "Ratings"), a.unsupported);
  check("index: only served routes are asked, with parameters they accept", calls.length === 4 && calls.every((c) => !/[?&](sort|page|band|status|class|q)=/.test(c)), calls);
  check("index: search and sort work on the whole snapshot", (await S.rankings({ cohort: "fungible", q: a.rows[1].symbol })).total === 1 &&
    (await S.rankings({ cohort: "fungible", sort: "-rank" })).rows[0].rank === Math.max(...w.ranks.map((r) => r.rank || 0)));
  const on = a.rows.filter((r) => r.chains.includes("eip155:1")), chained = await S.rankings({ cohort: "fungible", chain: "eip155:1" });
  check("index: the chain filter keeps ranks as published and lists the chains there are", a.chains.includes("eip155:1") && on.length > 0 && chained.total === on.length && chained.unfiltered === a.total &&
    chained.rows.every((r) => r.rank === a.rows.find((x) => x.asset_id === r.asset_id).rank), [a.chains, chained.total]);
  const old = await load({ over: async (p, q) => { // rows with names, from an API that does not serve chains yet
    if (p !== RANK) return null;
    const b = await (await answer(w, p + "?" + q, { cleared: true })).json(); b.data.forEach((d) => { delete d.chains; }); return json(200, b);
  } }).S.rankings({ cohort: "fungible", chain: "eip155:1" });
  check("index: when rows do not state their chains the filter is off and says so, and no asset is hidden", old.ok && old.total === a.total && old.unsupported.includes("chain") && old.notices.some((n) => n.title === "Filters" && /chain/.test(n.detail)), old);
  const none = await S.rankings({ cohort: "nft" });
  check("index: a cohort with no snapshot says so", !none.ok && none.reason === "not-found" && /No ranking has been published/.test(none.message), none);
  const early = await S.rankings({ cohort: "fungible", as_of: "2025-01-01" });
  check("index: a date before the first snapshot is not-found and offers the dates that exist", !early.ok && early.reason === "not-found" && early.snapshots.length > 0, early);
  check("index: with nothing published the reader is still offered every cohort", ["fungible", "rwa-distributed", "rwa-represented", "nft"].every((c) => none.cohorts.some((x) => x.id === c)), none);
  check("index: from the current list an asset opens as it is now, from a dated one at that date", a.snapshot.current === true && (await S.rankings({ cohort: "fungible", as_of: "2026-11-03" })).snapshot.current === false);
  const quiet = await S.rankings({ cohort: "fungible", sort: "name" });
  check("index: a link with filters that cannot be applied says which, and only then", !quiet.notices.some((n) => /^(Filters|Sort)$/.test(n.title)));
  const bySev = await S.rankings({ cohort: "fungible", sort: "-severity" }), only = await S.rankings({ cohort: "fungible", band: mine.band, status: "rated" });
  check("index: sorting by severity puts rated assets first and keeps every row", bySev.total === a.total && bySev.rows[0].rating.value != null && bySev.rows.at(-1).rating.value === null, bySev.rows.map((r) => r.rating.value));
  check("index: a band and status filter keeps only rows that have them", only.total > 0 && only.total < a.total && only.rows.every((r) => r.rating.band === mine.band && r.rating.status === "rated"), only.total);
  const past = await S.rankings({ cohort: "fungible", as_of: "2026-11-03" });
  check("index: a past list shows the ratings of that day, not today's", past.ok && past.rows.every((r) => r.rating.value === null), past.rows && past.rows.map((r) => r.rating));
  const down = load({ over: async (p) => (p === "/api/v1/ratings" ? json(503, { data: { error: { code: "registry_unavailable", message: "x" } }, meta: {}, status: "error", links: {} }) : null) }).S;
  const asked = await down.rankings({ cohort: "fungible", band: "high", status: "rated", sort: "-severity" });
  check("index, ratings down: ranks stand, no rating is shown as missing, and the page says why", asked.ok && asked.rows.every((r) => r.rating.status === "not_listed") && asked.notices.some((n) => n.title === "Ratings" && /^The rating service did not answer\. No rating is shown here/.test(n.detail) && !/503|HTTP/.test(n.detail)), asked.notices);
  check("index, ratings down: band, status and severity sort in a link are named as not applied, and every row stays", asked.total === a.total &&
    asked.notices.some((n) => n.title === "Filters" && /risk band and one rating status/.test(n.detail)) && asked.notices.some((n) => n.title === "Sort"), asked.notices);
}
// The current snapshot is the API's answer, not the newest date (#170 rollback alias).
{
  const NEW = "2026-11-09T00:00:00.000Z";
  const later = { over: async (p, q) => {
    if (p === RANK + "/snapshots") { const b = await (await answer(w, RANK + "/snapshots")).json(); b.data.unshift({ ...b.data[0], snapshot_id: "later", snapshot_at: NEW }); return json(200, b); }
    if (p === RANK && q.get("as_of")) { const b = await (await answer(w, RANK + "?include=all")).json(); Object.assign(b.meta.coverage.snapshot, { snapshot_id: "later", snapshot_at: NEW }); return json(200, b); }
    return null;
  } };
  const { S } = load(later);
  const now = await S.rankings({ cohort: "fungible" });
  check("index, list set back: the snapshot in use is current, and the later one is named", now.latest && now.current === "2026-11-02" && now.newer_than_current === "2026-11-09", now);
  const next = await S.rankings({ cohort: "fungible", as_of: "2026-11-09" });
  check("index, list set back: the later snapshot is not called current", next.ok && next.latest === false && next.current === "2026-11-02" && next.newer_than_current === null, next);
  const plain = await load().S.rankings({ cohort: "fungible" });
  check("index, not set back: no later snapshot is claimed", plain.latest && plain.newer_than_current === null);
}
// Names as they were known when the snapshot was published; the row's own when it has them (#1423).
{
  const { S, calls } = load({ bare: true });
  const a = await S.rankings({ cohort: "fungible" });
  const dir = new URLSearchParams(calls.find((c) => c.startsWith("/api/v1/assets?")).split("?")[1]);
  check("index: the directory is read as known at the snapshot's publication", dir.get("as_of") === a.snapshot.as_of && dir.get("known_at") === a.snapshot.published_at, calls);
  const own = load({ over: async (p) => { if (p !== RANK) return null; const b = await (await answer(w, RANK + "?include=all")).json();
    b.data.forEach((r, i) => Object.assign(r, i ? { ticker: "OWN" + i, display_name: "Own name " + i, class: "protocol_token" } : { ticker: null, display_name: null, class: null, null_reasons: { ticker: "not-recorded" } })); return json(200, b); } });
  const o = await own.S.rankings({ cohort: "fungible" });
  check("index: names on the rows are used without a directory read, and a missing one stays an identifier", o.rows[1].name === "Own name 1" && o.rows[0].name.startsWith("ast_") &&
    !own.calls.some((c) => c.startsWith("/api/v1/assets?")), own.calls);
}
// NFT collections: an indicative value, never a capitalization (#172).
{
  const nftBody = async () => { const b = await (await answer(w, RANK + "?include=all")).json(); b.meta.coverage.snapshot.cohort = "nft";
    b.data.forEach((r) => { r.indicative_value = { ...r.circulating_market_cap, measure: "indicative" }; delete r.circulating_market_cap; }); return json(200, b); };
  const { S } = load({ over: (p) => p === "/api/v1/rankings/nft" ? nftBody() : p.endsWith("/capitalization") ? answer(w, `/api/v1/assets/${w.rated}/capitalization`).then((r) => r.json()).then((b) => { b.data.indicative_value = b.data.circulating_market_cap; delete b.data.circulating_market_cap; return json(200, b); }) : null });
  const n = await S.rankings({ cohort: "nft" });
  check("index, NFT: the measure is named, and labelled as not a market cap", n.ok && n.measure.key === "indicative_value" && /not market cap/.test(n.measure.note) && n.notices.some((x) => /not a market capitalization/.test(x.detail)) && Number(n.rows[0].cap_usd) > 0, n);
  check("index, tokens: no indicative label", (await S.rankings({ cohort: "fungible" })).measure === null);
  const one = await S.asset(w.rated);
  check("asset, NFT: the value carries the same label", one.snapshot.measure && one.snapshot.measure.key === "indicative_value" && Number(one.snapshot.cap_usd) > 0, one.snapshot);
  const sb = { window: {} }; sb.globalThis = sb.window; vm.createContext(sb); vm.runInContext(js("research-export.js"), sb);
  const X = sb.window.DefiResearchExport || sb.DefiResearchExport;
  const head = X.cohortCSV(n).split("\r\n")[0], row = JSON.parse(X.cohortJSON(n)).rows[0];
  check("export, NFT: no column is called a capitalization", !/cap_/.test(head) && /indicative_value_usd/.test(head) && !Object.keys(row).some((k) => /^cap_/.test(k)) && row.indicative_value_usd !== "", head);
  check("export, tokens: columns are unchanged", /cap_usd.*cap_unit.*cap_as_of/.test(X.cohortCSV(await S.rankings({ cohort: "fungible" })).split("\r\n")[0]));
}
// Real-world assets: value at issuer NAV, in the cohort of the asset's type (#171).
{
  const RW = "/api/v1/rankings/rwa-represented", CAP = `/api/v1/assets/${w.rated}/capitalization`;
  const nav = (d) => { d.rwa_nav_value = { ...d.circulating_market_cap, measure: "supply-at-nav" }; delete d.circulating_market_cap; };
  const nowhere = async () => { const b = await (await answer(w, CAP)).json(); nav(b.data); Object.assign(b.data, { rank: null, rank_status: "not-catalogued", rwa_nav_value: { value: null, unit: "USD", reason: "not-in-this-snapshot", cap_status: null } }); return json(200, b); };
  const world = (listed) => load({ over: async (p) => {
    if (p === RW) { const b = await (await answer(w, RANK + "?include=all")).json(); b.meta.coverage.snapshot.cohort = "rwa-represented"; b.data.forEach(nav); return json(200, b); }
    if (p === `/api/v1/assets/${w.rated}`) { const b = await (await answer(w, p)).json(); b.data.class = "rwa"; return json(200, b); }
    if (p.startsWith(CAP) && !p.endsWith("/history")) { const b = await (await answer(w, CAP)).json(); nav(b.data); return listed ? json(200, b) : nowhere(); }
    return null;
  } });
  const x = world(true), n = await x.S.rankings({ cohort: "rwa-represented" });
  check("index, real-world assets: valued at issuer NAV, and never called a market cap", n.ok && n.measure.key === "rwa_nav_value" && /not market cap/.test(n.measure.note) && Number(n.rows[0].cap_usd) > 0 && n.notices.some((y) => y.title === "Value at issuer NAV") && !n.notices.some((y) => y.title === "Indicative value"), n);
  const one = await x.S.asset(w.rated);
  check("asset, real-world: read from its own cohorts, with the NAV label", one.snapshot.measure?.key === "rwa_nav_value" && Number(one.snapshot.cap_usd) > 0 && ["rwa-distributed", "rwa-represented"].every((c) => x.calls.some((u) => u.includes("/capitalization?") && u.includes("cohort=" + c))), x.calls);
  // The API has no such list yet: the page still says what that means, and offers the others.
  const none = await load().S.rankings({ cohort: "rwa-distributed" });
  check("index, a list the API does not know yet: nothing published for it, not an outage, and every list is offered", !none.ok && none.reason === "not-found" && none.message === "No ranking has been published for Real-world assets, distributed yet." && none.cohorts.length === 4 && none.snapshots.length === 0, none);
  const kind = (over) => load({ over: async (p, q) => {
    if (p === `/api/v1/assets/${w.rated}`) { const b = await (await answer(w, p)).json(); b.data.class = "rwa"; return json(200, b); }
    return over ? over(p, q) : null;
  } }).S.asset(w.rated);
  const early = await kind();
  check("asset, real-world, no list of its kind yet: said so, not that a request was refused", early.ok && early.snapshot.cap_usd === null && early.snapshot.rank === null && /No ranking is published for this kind of asset yet/.test(early.snapshot.rank_reason), early.snapshot);
  const old = await kind((p, q) => (/^rwa-/.test(q.get("cohort") || "") ? answer(w, p + "?cohort=no-such-list") : null));
  check("asset, real-world, an API that does not know the lists: the same words", old.ok && old.snapshot.rank_reason === early.snapshot.rank_reason, old.snapshot);
  const lost = await kind((p) => (/capitalization$/.test(p) ? json(503, {}) : null));
  check("asset, real-world, lists down: still a service that did not answer", /did not answer/.test(lost.snapshot.rank_reason), lost.snapshot);
  const off = await world(false).S.asset(w.rated);
  check("asset, real-world, in neither cohort: no figure and a reason", off.ok && off.snapshot.cap_usd === null && !!off.snapshot.rank_reason, off.snapshot);
  const plainCalls = load({}); await plainCalls.S.asset(w.rated);
  check("asset, any other class: the real-world cohorts are not read", !plainCalls.calls.some((u) => u.includes("cohort=rwa")), plainCalls.calls);
}
// A list longer than one read, walked by cursor.
{
  const page = (rows, next, id) => async () => { const b = await (await answer(w, RANK + "?include=all")).json(); b.data = b.data.slice(...rows); b.links.next = next; if (id) b.meta.coverage.snapshot.snapshot_id = id; return json(200, b); };
  const two = (id) => ({ over: (p, q) => p !== RANK ? null : q.get("cursor") ? page([2], null, id)() : page([0, 2], RANK + "?include=all&cursor=c2")() });
  const a = await load(two()).S.rankings({ cohort: "fungible" });
  check("index: a second page is read before anything is sorted or counted", a.ok && a.unfiltered > 2 && new Set(a.rows.map((r) => r.asset_id)).size === a.rows.length, a);
  const b = await load(two("another-snapshot")).S.rankings({ cohort: "fungible" });
  check("index: pages from two snapshots are never joined", !b.ok && b.reason === "unavailable", b);
  const c = await load({ over: (p) => p === RANK ? page([0, 1], RANK + "?cursor=again")() : null }).S.rankings({ cohort: "fungible" });
  check("index: an endless list stops at the cap and is not shown in part", !c.ok && c.reason === "unavailable" && /not shown in part/.test(c.message), c);
}
{
  const a = await load({ bare: true, over: (p) => p === "/api/v1/assets" ? json(503, {}) : null }).S.rankings({ cohort: "fungible" });
  check("index: directory down: rows stay, named by identifier, and the page says so", a.ok && a.rows.every((r) => r.name.startsWith("ast_") && r.symbol === "") && a.notices.some((n) => n.title === "Names"), a.notices);
}

// ── Asset ───────────────────────────────────────────────────────────────────
{
  const { S, calls } = load();
  const a = await S.asset(w.rated);
  const ev = (await (await answer(w, `/api/v1/assets/${w.rated}/evidence`)).json()).data.snapshot;
  check("asset: rating is the published one", a.ok && a.snapshot.rating.value === ev.rating.value && a.snapshot.rating.band === ev.rating.band && a.snapshot.snapshot_id === w.riskSnapshot, a.snapshot && a.snapshot.rating);
  check("asset: rank and capitalization come from the ranking snapshot, with its own date", a.snapshot.rank === 1 && Number(a.snapshot.cap_usd) > 0 && a.snapshot.rank_as_of !== a.snapshot.as_of, a.snapshot);
  check("asset: the inputs of the evidence body's own capitalization are not shown beside the page's figure", a.snapshot.cap_inputs === null, a.snapshot.cap_inputs);
  check("asset: every observation id is listed once per dimension", a.snapshot.dimensions.every((d) => new Set(d.evidence_ids).size === d.evidence_ids.length));
  check("asset: the timeline is the served history, asked for once", !a.timeline.unavailable && calls.filter((c) => /timeline/.test(c)).length === 1 && a.timeline.events.some((e) => e.type === "rating_published" && e.snapshot_id === w.riskSnapshot), a.timeline);
  check("asset: downloads name the snapshot on screen", a.downloads.csv.endsWith("snapshot=" + w.riskSnapshot) && (await answer(w, a.downloads.csv)).status === 200, a.downloads);
  const st = await S.asset(w.stale);
  check("asset: a stale input leaves no overall figure and gives the reason", st.ok && st.snapshot.rating.value === null && st.snapshot.rating.withheld_reason === "input_stale", st.snapshot.rating);
  const un = await S.asset(w.unrated);
  check("asset: recorded but never rated: capitalization shown, rating 'not published'", un.ok && un.snapshot.rating.status === "not_published" && un.snapshot.rank === 3, un.snapshot);
  const past = await S.asset(w.rated, "2026-11-03");
  check("asset: a date before the rating names the one published later, and only then", past.latest_rating.snapshot_id === w.riskSnapshot && un.latest_rating === null && a.latest_rating === null, past.latest_rating);
  check("asset: a date before the rating never shows today's rating", past.ok && past.snapshot.rating.value === null && past.snapshot.rank === 1, past.snapshot);
  const t = await S.asset(w.tomb);
  check("asset: a retired identifier names its successor and has no snapshot", t.ok && t.snapshot === null && /^ast_/.test(t.asset.lifecycle.successor_id), t.asset);
  const u = await S.asset("ast_00000000000000000000000000");
  check("asset: an unknown identifier is not-found", !u.ok && u.reason === "not-found" && u.lacks === undefined, u);
  const gap = [await S.asset(w.rated, "2020-01-01"), await S.asset(w.rated, "yesterday"), await S.asset(w.rated, null, "none")];
  check("asset: a date before its record, a date that is none and a snapshot that is none are told apart", JSON.stringify(gap.map((x) => [x.ok, x.reason, x.lacks])) === '[[false,"not-found","record"],[false,"not-found","date"],[false,"not-found","snapshot"]]', gap);
  const tick = await S.asset("PL0");
  check("asset: a ticker is resolved to candidates, not guessed", !tick.ok && tick.candidates.length === 1 && tick.candidates[0].asset_id === w.rated, tick);
  const own = await load({ cleared: false }).S.asset(w.rated);
  const shown = own.snapshot.dimensions.flatMap((d) => d.features).filter((f) => f.value != null);
  check("asset: with the deployed licence register no source value is shown, and each says why", own.ok && shown.length === 0 && own.snapshot.evidence.every((e) => /withheld under source licence/i.test(e.summary)), shown);
  check("asset: a withheld source value does not leak through its status", own.snapshot.evidence.every((e) => e.status === "unavailable") && own.snapshot.dimensions.every((d) => d.features.every((f) => f.observations === undefined || !f.withheld_under_licence || (f.status === "unavailable" && f.feature_status === null))), own.snapshot.evidence.map((e) => e.status));
  const served = ev.dimensions.map((d) => d.features.length), got = a.snapshot.dimensions.map((d) => d.features.length);
  check("asset: every served input of every dimension reaches the page", JSON.stringify(served) === JSON.stringify(got) && served.some((n) => n > 1), { served, got });
  // Is a newer rating in force?
  const evPath = `/api/v1/assets/${w.rated}/evidence`;
  const newer = (q) => q.get("as_of") || q.get("snapshot") ? null : answer(w, evPath).then((r) => r.json()).then((b) => { Object.assign(b.data.snapshot, { snapshot_id: "f".repeat(64), as_of: "2027-01-01T00:00:00.000Z" }); return json(200, b); });
  const day0 = ev.as_of.slice(0, 10);
  const fresh = await S.asset(w.rated, day0);
  check("asset, dated: the rating in force is not called superseded", fresh.ok && fresh.superseded_by === null && !fresh.currency_unknown, fresh.superseded_by);
  const N = load({ over: (p, q) => p === evPath ? newer(q) : null }).S;
  const oldA = await N.asset(w.rated, day0), oldR = await N.rating(w.rated, w.riskSnapshot);
  check("asset and rating, dated: a newer rating is named", [oldA, oldR].every((x) => x.ok && x.superseded_by && x.superseded_by.snapshot_id === "f".repeat(64)) && oldA.latest === false, [oldA.superseded_by, oldR.superseded_by]);
  const U = load({ over: (p, q) => p === evPath && !q.get("as_of") && !q.get("snapshot") ? json(503, {}) : null }).S;
  const unkA = await U.asset(w.rated, day0), unkR = await U.rating(w.rated, w.riskSnapshot);
  check("asset and rating, current read down: shown, and marked as not checked", [unkA, unkR].every((x) => x.ok && x.currency_unknown === true && x.superseded_by === null) && unkA.latest === false, [unkA.latest, unkR.currency_unknown]);
  // Accepted corrections are on the timeline; a rejected request is not.
  const fixed = await S.asset(w.B);
  const corrected = fixed.timeline.events.filter((e) => e.type === "correction");
  check("asset: an accepted correction is on the timeline once, with old and new value", corrected.length === 1 && /ticker.* corrected from .+ to “ABD”/.test(corrected[0].summary), fixed.timeline);
  check("asset: a rejected request is not shown as a correction", !a.timeline.events.some((e) => e.type === "correction"), a.timeline);
  const cDown = load({ over: (p) => /(corrections|timeline)$/.test(p) ? json(503, {}) : null }).S;
  check("asset and rating, history down: said, not shown as none", !!(await cDown.asset(w.rated)).timeline.unavailable && (await cDown.rating(w.rated, w.riskSnapshot)).corrections_unknown === true);
  const named = await load({ over: (p) => p === "/api/v1/entities/" + w.E ? answer(w, p).then((r) => r.json()).then((b) => { b.data.display_name = "Synthetic Issuer"; return json(200, b); }) : null }).S.asset(w.rated);
  check("asset: the issuer is named from its record, and keeps its identifier", named.asset.issuer.name === "Synthetic Issuer" && named.asset.issuer.entity_id === w.E && a.asset.issuer.name === "Registry entity", [named.asset.issuer, a.asset.issuer]);
  const evDown = await load({ over: (p) => /evidence$/.test(p) ? json(503, {}) : null }).S.asset(w.rated);
  check("asset: rating service down: 'unreadable', not 'no rating'", evDown.ok && evDown.snapshot.rating.status === "unreadable" && evDown.snapshot.rating.value === null, evDown.snapshot && evDown.snapshot.rating);
  const capDown = await load({ over: (p) => /capitalization$/.test(p) ? json(503, {}) : null }).S.asset(w.rated);
  check("asset: capitalization down: no figure, the reason says the service did not answer", capDown.ok && capDown.snapshot.cap_usd === null && /did not answer/.test(capDown.snapshot.rank_reason), capDown.snapshot);
}

// ── Rating record, and the parts not served ─────────────────────────────────
{
  const { S, calls } = load();
  const r = await S.rating(w.rated, w.riskSnapshot);
  check("rating: the permalink answers exactly the snapshot named", r.ok && r.snapshot.snapshot_id === w.riskSnapshot, r);
  const pick = await S.rating(w.rated);
  check("rating: without a snapshot the reader is asked to choose", !pick.ok && pick.reason === "choose" && pick.snapshots[0].snapshot_id === w.riskSnapshot, pick);
  const no = await S.rating(w.rated, "0".repeat(64));
  check("rating: an unknown snapshot is not-found, and the published ones are offered", !no.ok && no.reason === "not-found" && no.snapshots.length === 1 && no.snapshots[0].snapshot_id === w.riskSnapshot, no);
  const before = calls.length;
  for (const [n, p] of [["licences", S.licences()]]) {
    const x = await p;
    check(`${n}: says it is not served, without a request`, !x.ok && x.reason === "unavailable" && x.unserved === true && /not served/.test(x.message), x);
  }
  check("parts not served cost no request", calls.length === before, calls.slice(before));
}

// ── Every way a route can fail is "unavailable" ─────────────────────────────
const BREAK = {
  "401": () => json(401, { error: "login" }), "403": () => json(403, { error: "no" }),
  "429": () => json(429, { data: { error: { code: "rate_limited", message: "slow down" } }, status: "error" }, { "retry-after": "30" }),
  "503": () => json(503, "{}"), "404 that is not the API's": () => new Response("<html>not here</html>", { status: 404, headers: { "content-type": "text/html" } }),
  "200 with an HTML page": () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
  "200 without the envelope": () => json(200, { rows: [], snapshot: {} }),
  "interrupted": () => { throw new TypeError("network"); },
};
for (const [name, res] of Object.entries(BREAK)) {
  const { S } = load({ over: () => res() });
  for (const [what, ans] of [["index", await S.rankings({ cohort: "fungible" })], ["asset", await S.asset(w.rated)], ["rating", await S.rating(w.rated, w.riskSnapshot)]]) {
    check(`${what}, ${name}: unavailable, with a plain reason and no data`, !ans.ok && ans.reason === "unavailable" && ans.message.length > 20 && !ans.rows && !ans.snapshot && !/undefined|\[object/.test(ans.message), ans);
  }
}
{
  const { S, scripts, calls } = load({ preload: false });
  const a = await S.rankings({ cohort: "fungible" });
  check("client script fails to load: unavailable, and no fixture is read in its place", !a.ok && a.reason === "unavailable" && scripts.length === 1 && calls.length === 0, { a, scripts, calls });
  await S.rankings({ cohort: "fungible" });
  check("…and the next attempt tries again", scripts.length === 2, scripts);
}

// ── A rating that no longer applies ─────────────────────────────────────────
{ // The same day's snapshot was published again a week later, with a corrected input.
  const x = await buildEndedWorld({ reissue: true }), of = (over = () => null) => load({ over: async (p, q) => (await over(p, q)) || answer(x, p + "?" + q) }).S;
  const S = of(), old = await S.asset(x.A, "2026-12-01", x.first), now = await S.asset(x.A), again = await S.asset(x.A, null, x.second);
  check("asset, by snapshot: the first publication of a day is opened, not its reissue", old.ok && old.snapshot.snapshot_id === x.first && old.latest === false && old.snapshot.published_at.startsWith("2026-12-01") && old.superseded_by.snapshot_id === x.second, old.snapshot);
  check("asset, by snapshot: the reissue is the current rating, and carries the day it was published", again.ok && again.snapshot.snapshot_id === x.second && now.snapshot.snapshot_id === x.second && again.snapshot.published_at.startsWith("2026-12-08") && again.snapshot.as_of.startsWith("2026-12-01") && !again.superseded_by && !again.not_in_force, again.snapshot);
  const none = await S.asset(x.A, null, "0".repeat(64));
  check("asset, by a snapshot that is not this asset's: not found, never another rating", !none.ok && none.reason === "not-found", none);
  const rows = (await S.asset(x.A)).timeline.events.filter((e) => e.snapshot_id);
  check("asset: every rating in the history names its own snapshot", rows.some((e) => e.type === "rating_published" && e.snapshot_id === x.first) && rows.some((e) => e.snapshot_id === x.second), rows);
}
{ // The next day's snapshot leaves one asset out.
  const x = await buildEndedWorld({ reissue: false }), of = (over = () => null) => load({ over: async (p, q) => (await over(p, q)) || answer(x, p + "?" + q) }).S;
  const S = of(), a = await S.asset(x.B, "2026-12-01"), r = await S.rating(x.B, x.first), c = await S.compare([x.A, x.B], "2026-12-01");
  check("left out of the newest snapshot: the dated asset page and the record say no rating is in force", [a, r].every((v) => v.ok && v.not_in_force === "none" && !v.superseded_by) && a.latest === false, [a.not_in_force, r.not_in_force]);
  check("left out of the newest snapshot: a dated comparison marks that asset, and only it", c.ok && c.subjects.find((s) => s.asset_id === x.B).not_in_force === true && c.subjects.find((s) => s.asset_id === x.A).not_in_force === false && !c.currency_unknown, c.subjects.map((s) => s.not_in_force));
  const down = await of((p, q) => (/\/compare$/.test(p) && !q.get("as_of") ? json(503, {}) : null)).compare([x.A, x.B], "2026-12-01");
  check("dated comparison, today's ratings down: shown, and marked as not checked", down.ok && down.currency_unknown === true && down.subjects.every((s) => !s.not_in_force), down.currency_unknown);
  withdrawModel(x, x.A);
  const wa = await S.asset(x.A, "2026-12-02"), wc = await S.compare([x.A, x.B], "2026-12-02");
  check("withdrawn model version: the dated page still opens it, marked withdrawn and not in force", wa.ok && wa.snapshot.model_withdrawn === true && wa.not_in_force === "none" && wa.latest === false, wa.snapshot && wa.snapshot.model_withdrawn);
  check("withdrawn model version: a dated comparison marks it", wc.ok && wc.subjects.find((s) => s.asset_id === x.A).rating.model_withdrawn === true, wc.subjects.map((s) => s.rating));
}
suiteResult(checked - failed, failed);
