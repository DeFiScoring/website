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
import { buildLiveWorld, answer } from "./lib/research-live-world.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const js = (f) => fs.readFileSync(path.join(root, "assets/js", f), "utf8");
const w = await buildLiveWorld();

// over(path, search) may return a Response, throw, or return null to let the real handler answer.
function load({ over = () => null, cleared = true, preload = true } = {}) {
  const calls = [];
  const fetch = async (u) => {
    const x = new URL(String(u), "https://defiscoring.test");
    calls.push(x.pathname + x.search);
    if (!x.pathname.startsWith("/api/v1/")) throw new Error("live mode read " + x.pathname);
    return (await over(x.pathname, x.searchParams)) || answer(w, x.pathname + x.search, { cleared });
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
  const { S, calls } = load();
  const a = await S.rankings({ cohort: "fungible" });
  check("index: answered from the served routes, not demo", a.ok && a.demo === false && S.mode() === "live", a);
  check("index: every row, rank and capitalization is the API's own, in its order",
    JSON.stringify(a.rows.map((r) => [r.asset_id, r.rank])) === JSON.stringify(w.ranks.map((r) => [r.subject.subject_id, r.rank]).concat(a.rows.slice(w.ranks.length).map((r) => [r.asset_id, r.rank]))) &&
    w.ranks.filter((r) => r.rank != null).every((r) => Number(r.circulating_market_cap.value) === Number(a.rows.find((x) => x.asset_id === r.subject.subject_id).cap_usd)), a.rows);
  const held = a.rows.find((r) => r.asset_id === w.withheld);
  check("index: a withheld row keeps its reason and has no figure", held && held.rank === null && held.cap_usd === null && held.cap_status === "unavailable" && /disagree/.test(held.rank_reason), held);
  check("index: no rating is invented, and the page is told it cannot filter by one", a.rows.every((r) => r.rating.status === "not_listed" && r.rating.value === null) &&
    a.unsupported.includes("band") && a.notices.some((n) => n.title === "Ratings"), a.unsupported);
  check("index: only served routes are asked, with parameters they accept", calls.length === 3 && calls.every((c) => !/[?&](sort|page|band|status|class|q)=/.test(c)), calls);
  check("index: search and sort work on the whole snapshot", (await S.rankings({ cohort: "fungible", q: a.rows[1].symbol })).total === 1 &&
    (await S.rankings({ cohort: "fungible", sort: "-rank" })).rows[0].rank === Math.max(...w.ranks.map((r) => r.rank || 0)));
  const none = await S.rankings({ cohort: "rwa" });
  check("index: a cohort with no snapshot says so", !none.ok && none.reason === "not-found" && /No ranking has been published/.test(none.message), none);
  const early = await S.rankings({ cohort: "fungible", as_of: "2025-01-01" });
  check("index: a date before the first snapshot is not-found and offers the dates that exist", !early.ok && early.reason === "not-found" && early.snapshots.length > 0, early);
  const nft = await S.rankings({ cohort: "nft" });
  check("index: NFTs are refused as not capitalization-ranked", !nft.ok && /not by capitalization/.test(nft.message), nft);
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
  const a = await load({ over: (p) => p === "/api/v1/assets" ? json(503, {}) : null }).S.rankings({ cohort: "fungible" });
  check("index: directory down: rows stay, named by identifier, and the page says so", a.ok && a.rows.every((r) => r.name.startsWith("ast_") && r.symbol === "") && a.notices.some((n) => n.title === "Names"), a.notices);
}

// ── Asset ───────────────────────────────────────────────────────────────────
{
  const { S, calls } = load();
  const a = await S.asset(w.rated);
  const ev = (await (await answer(w, `/api/v1/assets/${w.rated}/evidence`)).json()).data.snapshot;
  check("asset: rating is the published one", a.ok && a.snapshot.rating.value === ev.rating.value && a.snapshot.rating.band === ev.rating.band && a.snapshot.snapshot_id === w.riskSnapshot, a.snapshot && a.snapshot.rating);
  check("asset: rank and capitalization come from the ranking snapshot, with its own date", a.snapshot.rank === 1 && Number(a.snapshot.cap_usd) > 0 && a.snapshot.rank_as_of !== a.snapshot.as_of, a.snapshot);
  check("asset: every observation id is listed once per dimension", a.snapshot.dimensions.every((d) => new Set(d.evidence_ids).size === d.evidence_ids.length));
  check("asset: the timeline says it is not served, and is not asked for", /not served/.test(a.timeline.unavailable) && !calls.some((c) => /timeline/.test(c)), a.timeline);
  check("asset: downloads name the snapshot on screen", a.downloads.csv.endsWith("snapshot=" + w.riskSnapshot) && (await answer(w, a.downloads.csv)).status === 200, a.downloads);
  const st = await S.asset(w.stale);
  check("asset: a stale input leaves no overall figure and gives the reason", st.ok && st.snapshot.rating.value === null && st.snapshot.rating.withheld_reason === "input_stale", st.snapshot.rating);
  const un = await S.asset(w.unrated);
  check("asset: recorded but never rated: capitalization shown, rating 'not published'", un.ok && un.snapshot.rating.status === "not_published" && un.snapshot.rank === 3, un.snapshot);
  const past = await S.asset(w.rated, "2026-11-03");
  check("asset: a date before the rating never shows today's rating", past.ok && past.snapshot.rating.value === null && past.snapshot.rank === 1, past.snapshot);
  const t = await S.asset(w.tomb);
  check("asset: a retired identifier names its successor and has no snapshot", t.ok && t.snapshot === null && /^ast_/.test(t.asset.lifecycle.successor_id), t.asset);
  const u = await S.asset("ast_00000000000000000000000000");
  check("asset: an unknown identifier is not-found", !u.ok && u.reason === "not-found", u);
  const tick = await S.asset("PL0");
  check("asset: a ticker is resolved to candidates, not guessed", !tick.ok && tick.candidates.length === 1 && tick.candidates[0].asset_id === w.rated, tick);
  const own = await load({ cleared: false }).S.asset(w.rated);
  const shown = own.snapshot.dimensions.flatMap((d) => d.features).filter((f) => f.value != null);
  check("asset: with the deployed licence register no source value is shown, and each says why", own.ok && shown.length === 0 && own.snapshot.evidence.every((e) => /withheld under source licence/i.test(e.summary)), shown);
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
  check("rating: an unknown snapshot is not-found", !no.ok && no.reason === "not-found", no);
  const before = calls.length;
  for (const [n, p] of [["peers", S.peers(w.rated)], ["compare", S.compare([w.rated, w.stale])], ["licences", S.licences()], ["changelog", S.changelog({})]]) {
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
suiteResult(checked - failed, failed);
