// Registry record panel on the asset page: assets/js/registry-record.js
// rendering real Read API v1 responses (test/fixtures/read-api/recorded.json,
// recorded from the #378 → #394 → #397 handlers at f7bd14a).
//
// Checks: a null is never shown as 0 and always says why; a licence-withheld
// field is listed and labelled; a tombstone links to its successor on this
// site keeping as_of; none-yet and populated capitalisation; FDV and TVL kept
// apart from the circulating cap; exact decimal formatting; escaping.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log("  PASS  " + name); }
  else { failed++; console.log("  FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}
const R = JSON.parse(readFileSync(path.join(ROOT, "test/fixtures/read-api/recorded.json"), "utf8")).responses;
const sb = { window: {} };
vm.createContext(sb);
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/registry-record.js"), "utf8"), sb);
const G = sb.window.DefiRegistry;
const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/&(?:#39|amp|quot);/g, (entity) => ({ "&#39;": "'", "&amp;": "&", "&quot;": '"' })[entity]).replace(/\s+/g, " ");
const clone = (x) => JSON.parse(JSON.stringify(x));

ok("fixture: the eight recorded responses are present with their statuses",
  ["record_populated", "record_withheld", "record_tombstoned", "record_not_found", "cap_price_withheld", "cap_populated", "cap_none_yet", "cap_unavailable"].every((k) => R[k] && R[k].status) &&
  R.record_not_found.status === 404 && R.cap_unavailable.status === 503 && R.cap_none_yet.body.status === "none-yet");

// Populated record.
const pop = G.recordView(R.record_populated.body, "");
const pt = text(pop);
ok("record: ticker shown", /Ticker XYZ/.test(pt));
ok("record: absent name says Not recorded (never blank or 0)", /Name Not recorded/.test(pt) && /Legal name Not recorded/.test(pt));
ok("record: inclusion decision, date, policy version and policy link", /Inclusion: Included , decided 2023-11-15 under policy 1\.0\.0/.test(pt) && pop.includes('href="/methodology/inclusion-policy/"'));
ok("record: control facets not assessed are said, not guessed", (pop.match(/data-null="not-assessed"/g) || []).length === 4);
ok("record: corrections marker and policy link", /Corrections: none recorded/.test(pt) && pop.includes('href="/methodology/corrections/"'));
ok("record: provenance in a disclosure", /<details class="rg-prov">/.test(pop) && /ticker: steward, observed 2023-11-17/.test(pt));
ok("record: as-of, known-at and licence notice", /As of 2023-12-14, as known on 2023-12-14/.test(pt) && /data-licence/.test(pop));
ok("record: issuer id shown", pop.includes("ent_1shepy2k38vc43cnettey6kj1w"));

// Licence withholding.
const wh = G.recordView(R.record_withheld.body, "");
ok("withheld: name is listed and says withheld under a source licence", /Name Withheld under a source licence/.test(text(wh)) && /data-null="licence"/.test(wh));
ok("withheld: decimals withheld is said", /decimals Withheld under a source licence/.test(text(wh)), text(wh));
const nulls = (h) => (h.match(/<dd>(?!<)[^<]*<\/dd>/g) || []).filter((x) => /<dd>\s*(0|0\.0+)?\s*<\/dd>/.test(x));
ok("no empty or zero value cell for a null field", nulls(pop).length === 0 && nulls(wh).length === 0);

// Tombstone: successor link stays on this site and keeps as_of.
const tb = G.recordView(R.record_tombstoned.body, "2026-11-24");
const succ = R.record_tombstoned.body.data.tombstone.successors[0];
ok("tombstone: says why and when", /This registry id was redenominated on 2023-11-16/.test(text(tb)));
ok("tombstone: successor link on this site keeps as_of", tb.includes(`href="/research/asset/?id=${succ}&amp;as_of=2026-11-24"`), tb);
ok("tombstone: no record facts shown for a retired id", !/rg-facts/.test(tb));
ok("tombstone: without as_of the link has none", G.recordView(R.record_tombstoned.body, "").includes(`href="/research/asset/?id=${succ}"`));

// Capitalisation.
const cp = G.capView(R.cap_populated.body), ct = text(cp);
ok("cap: exact value formatted, rank and snapshot date", /\$1,000\.00 · rank 2 in the snapshot/.test(ct) && /snapshot 2026-11-02/.test(ct), ct);
ok("cap: FDV and TVL kept apart, each with a reason", /Measured separately: fully diluted valuation/.test(ct) && /protocol TVL Not applicable/.test(ct));
ok("cap: divergent supply definitions are listed, not resolved", /3 supply definitions disagree/.test(ct));
const cw = G.capView(R.cap_price_withheld.body), cwt = text(cw);
ok("cap: licence-withheld price is labelled, cap still shown", /Price: Withheld under a source licence/.test(cwt) && /\$1,000\.00/.test(cwt), cwt);
ok("cap: none-yet says not in a published snapshot, no figure", /Not in a published snapshot/.test(text(G.capView(R.cap_none_yet.body))) && !/\$/.test(G.capView(R.cap_none_yet.body)));

// 404 means "not in the registry" only when the v1 envelope says not_found.
ok("notFound: v1 not_found envelope", G.notFound(R.record_not_found) === true);
ok("notFound: a bare 404, an HTML 404 or another code is not 'not found'",
  G.notFound({ status: 404, body: null }) === false &&
  G.notFound({ status: 404, body: { error: "stubbed" } }) === false &&
  G.notFound({ status: 404, body: { data: { error: { code: "registry_unavailable" } } } }) === false &&
  G.notFound({ status: 503, body: R.record_not_found.body }) === false);

// Formatting and escaping.
ok("money: exact decimal string, rounding, separators", G.money("1234567.005", "USD") === "$1,234,567.01" && G.money("1000.000000", "USD") === "$1,000.00" && G.money("x", "USD") === null);
const x = clone(R.record_populated.body); x.data.ticker = "<img src=x onerror=alert(1)>";
ok("record: values are escaped", !/<img/.test(G.recordView(x, "")));
const y = clone(R.record_tombstoned.body); y.data.tombstone.successors = ['"><script>alert(1)</script>'];
const escapedTombstone = G.recordView(y, "");
ok("tombstone: successor id is escaped and encoded", !escapedTombstone.includes("<script") && escapedTombstone.includes("&lt;script&gt;"));
ok("unknown null reason is shown in words, not dropped", G.why("some-new-reason") === "some new reason");


// Live page path (#538): reads go through DefiApi, never a direct fetch.
async function livePage(search, serve, live = true) {
  const calls = [];
  const el = () => ({ innerHTML: "", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } });
  const panel = el(), body = el();
  const w = {
    ...(live === null ? {} : { DEFI_REGISTRY_LIVE: live }), location: { search },
    document: { getElementById: (i) => (i === "rg-panel" ? panel : i === "rg-body" ? body : null) },
    fetch: async (url, init) => {
      calls.push({ url, init });
      const r = serve(new URL(url, "https://x.invalid"));
      const t = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
      return { status: r.status, text: async () => t, headers: { get: () => null } };
    },
  };
  const c = { window: w, URLSearchParams, AbortController, setTimeout, clearTimeout };
  vm.createContext(c);
  vm.runInContext(readFileSync(path.join(ROOT, "assets/js/api-client.js"), "utf8"), c);
  vm.runInContext(readFileSync(path.join(ROOT, "assets/js/registry-record.js"), "utf8"), c);
  for (let i = 0; i < 20 && !panel.hidden && (body.attrs["aria-busy"] || !body.innerHTML); i++) await new Promise((r) => setTimeout(r, 5));
  return { html: body.innerHTML, hidden: panel.hidden, calls };
}
const serveBy = (rec, cap) => (u) => (/\/capitalization$/.test(u.pathname) ? cap : rec);
{
  const a = await livePage("?id=ast_x&as_of=2026-11-24", serveBy(R.record_populated, R.cap_populated));
  ok("live: record and capitalisation rendered through the client, panel shown", a.hidden === false && /data-registry="/.test(a.html) && /Ticker XYZ/.test(text(a.html)) && /\$1,000\.00/.test(text(a.html)), a.html.slice(0, 200));
  ok("live: both reads carry as_of, credentials omitted, JSON accepted",
    a.calls.length === 2 && a.calls.every((c) => /[?&]as_of=2026-11-24/.test(c.url) && c.init.credentials === "omit" && c.init.headers.Accept === "application/json"), a.calls.map((c) => c.url));
  const nf = await livePage("?id=ast_none", serveBy(R.record_not_found, R.cap_none_yet));
  ok("live: v1 not_found envelope says not in the registry", /data-registry="not-found"/.test(nf.html), nf.html);
  const bare = await livePage("?id=ast_x", () => ({ status: 404, body: "<html>nope</html>" }));
  ok("live: a bare HTML 404 is 'did not answer', never 'not found', and its number is not printed",
    /data-registry="unavailable"/.test(bare.html) && text(bare.html).trim() === "The registry did not answer. This is not an empty record; the rating above is unaffected.", bare.html);
  const down = await livePage("?id=ast_x", serveBy(R.record_populated, R.cap_unavailable));
  ok("live: capitalisation 503 is said, record still shown", /data-cap="unavailable"/.test(down.html) && /The capitalisation service did not answer, so no figure is shown\./.test(text(down.html)) && !/503/.test(text(down.html)) && /Ticker XYZ/.test(text(down.html)), down.html.slice(-300));
  const bad = await livePage("?id=ast_x", () => ({ status: 200, body: { nope: true } }));
  ok("live: a 200 that is not a v1 envelope is not rendered as a record", /data-registry="unavailable"/.test(bad.html), bad.html);
  for (const off of [null, false, "true", 1]) {
    const o = await livePage("?id=ast_x", serveBy(R.record_populated, R.cap_populated), off);
    ok(`off (DEFI_REGISTRY_LIVE ${off === null ? "not set" : JSON.stringify(off)}): panel hidden, nothing printed, no call`, o.hidden === true && o.html === "" && !o.calls.length, o);
  }
  for (const q of ["", "?symbol=AUR", "?id=AUR"]) {
    const o = await livePage(q, serveBy(R.record_populated, R.cap_populated));
    ok(`live, ${q || "no query"}: no asset named, so the panel is hidden and asks for nothing`, o.hidden === true && o.html === "" && !o.calls.length, o);
  }
  ok("source: the shell ships the panel hidden, so it cannot flash before the script runs", /<section id="rg-panel"[^>]* hidden>/.test(readFileSync(path.join(ROOT, "research/asset/index.html"), "utf8")));
  ok("source: no direct fetch left in the panel", !/root\.fetch\s*\(/.test(readFileSync(path.join(ROOT, "assets/js/registry-record.js"), "utf8")));
}

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
