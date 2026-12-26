// #121 — the RWA Asset Risk Score assigns no issuer and publishes no score
// without dated evidence.
//
// Fixtures A–C reproduce the issue: an empty feed rendered "720 A-" for a
// hard-coded leader; unknown issuers in an unknown category were scored as a
// tokenized treasury; a wallet whose every read failed showed "Wallet scanned,
// no RWA tokens". Fixture A must fail on the code before the fix.
// All names and values are synthetic and describe no real issuer.
import fs from "node:fs";
import vm from "node:vm";

const SRC = fs.readFileSync(new URL("../assets/js/rwa-asset-score.js", import.meta.url), "utf8");
const GRADES_SRC = fs.readFileSync(new URL("../assets/js/rwa-grade-bands.js", import.meta.url), "utf8");
const STATES_SRC = fs.readFileSync(new URL("../assets/js/state.js", import.meta.url), "utf8");
const EVIDENCE_FILE = JSON.parse(fs.readFileSync(new URL("../assets/data/rwa-evidence.json", import.meta.url), "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}

const NOW = Date.parse("2026-12-01T00:00:00Z");
const BUIDL = "0x7712c34205737192402172409a8f7ccef8aa2aec";
const fac = (rating, as_of = "2026-10-01", review_by = "2027-06-01") => ({ rating, as_of, review_by, source: "fixture://doc/" + rating });
const FULL = { id: "ast_fixture_full", name: "Fixture Full Fund", issuer: "Fixture Issuer One",
  match: { tokens: [BUIDL], llama_slugs: ["fixture-full"] },
  factors: { issuer: fac("strong"), nav: fac("adequate"), redemption: fac("strong"), custody: fac("adequate"), oracle: fac("weak") } };
const NO_ORACLE = { id: "ast_fixture_no_oracle", name: "Fixture Partial Fund", issuer: "Fixture Issuer Two",
  match: { llama_slugs: ["fixture-partial"] },
  factors: { issuer: fac("strong"), nav: fac("strong"), redemption: fac("strong"), custody: fac("strong") } };
const EXPIRED = { id: "ast_fixture_expired", name: "Fixture Expired Fund", issuer: "Fixture Issuer Three",
  match: { llama_slugs: ["fixture-expired"] },
  factors: { issuer: fac("strong"), nav: fac("strong"), redemption: fac("strong"), custody: fac("strong"),
    oracle: fac("strong", "2025-01-01", "2026-01-01") } };
const EVIDENCE = { schema: "rwa-evidence/1", dataset_version: "fixture", max_age_days: 365, assets: [FULL, NO_ORACLE, EXPIRED] };

function makeEl() { return { innerHTML: "", addEventListener() {} }; }
/**
 * portfolio: the GET /api/portfolio answer, as a body, { status, body } or a
 * function of the request number; left out, the request fails like a network error.
 * page: a DefiWallet.pageWallet() answer for the states a bare address does not
 * have; change it with the returned `go(page)`.
 */
async function load({ feed, feedStatus = 200, wallet = null, provider = null, evidence = EVIDENCE_FILE, report = false, portfolio, page }) {
  const els = { "rwa-score-container": makeEl(), "rwa-protocols-list": makeEl(), "rwa-refresh-btn": makeEl() };
  const events = [];
  const published = { modules: {}, holdings: null };
  const requests = [];
  let now = page, follow = () => {};
  const window = {
    console: { warn() {}, log() {} },
    fetch: async (u, init) => {
      const url = String(u);
      requests.push({ url, cache: (init && init.cache) || "", credentials: init && init.credentials });
      if (url.startsWith("/api/portfolio?") && portfolio !== undefined) {
        const n = requests.filter((r) => r.url.startsWith("/api/portfolio?")).length;
        const answer = await (typeof portfolio === "function" ? portfolio(n, url) : portfolio);
        return new Response(JSON.stringify("status" in answer ? answer.body || {} : answer), { status: answer.status || 200 });
      }
      if (url.includes("rwa-evidence.json")) return new Response(JSON.stringify(evidence), { status: 200 });
      if (url.includes("llama.fi")) return new Response(JSON.stringify(feed), { status: feedStatus });
      throw new Error("unexpected fetch " + url);
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    dispatchEvent(e) { events.push(e); return true; },
    document: { readyState: "complete", getElementById: (id) => els[id] || null, addEventListener() {} },
    DefiWallet: page ? { pageWallet: () => now, onPageWallet(cb) { follow = cb; cb(now); }, provider }
      : wallet ? { address: wallet, provider, on() {} } : undefined,
    Date, Promise, Object, Array, Math, JSON, Number, String, RegExp, Error, Response, isNaN, isFinite, parseInt,
  };
  if (report) window.DefiRwaReport = {
    publishModule(k, r) { published.modules[k] = r; },
    publishHoldings(h) { published.holdings = h; },
  };
  window.window = window;
  vm.runInNewContext(GRADES_SRC, window);   // #523: the shared grade/tier table loads first, as on the page
  vm.runInNewContext(STATES_SRC, window);
  vm.runInNewContext(SRC, window);
  await window.DefiRWAScore.render();
  const read = () => els["rwa-score-container"].innerHTML + els["rwa-protocols-list"].innerHTML;
  const go = async (next) => { now = next; follow(now); await window.DefiRWAScore.render(); return read(); };
  return { window, html: read(), read, go, events, requests, published, api: window.DefiRWAScore, lib: window.DefiRWAScoreLib };
}
const at = (status, wallet) => ({ status, wallet: wallet || null, signedIn: status !== "signed-out" });
const plain = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
// The page lists every token it tracks, with the issuer from the registry. That
// list is the same for everyone, so what a feed or a wallet led to is what is left.
const trackedList = (html) => (html.match(/<ul[^>]*data-rwa-tracked[\s\S]*?<\/ul>/) || [""])[0];
const withoutList = (html) => html.replace(trackedList(html), "");
const rejecting = { request: async () => { throw new Error("rpc rejected"); } };
const zeros = { request: async () => "0x" + "0".repeat(64) };
const holdsBuidl = { request: async ({ params }) => params[0].to === BUIDL ? "0x" + (10n ** 18n).toString(16).padStart(64, "0") : "0x" + "0".repeat(64) };
const GRADE_RE = />\s*(A\+|A-|A|B-|B|C-|C|D)\s*</;

// ---- A: empty successful feed, no wallet -------------------------------------
{
  const A = await load({ feed: [] });
  check("A: no issuer is assigned (activeIssuer null)", A.api.activeIssuer === null, A.api.activeIssuer);
  check("A: no score, grade or tier rendered", !/\b720\b/.test(A.html) && !GRADE_RE.test(A.html) && !/Low Risk|Moderate Risk|Elevated Risk|High Risk/.test(A.html),
    A.html.slice(0, 300));
  const tracked = trackedList(A.html);
  check("A: no hard-coded issuer name appears outside the list of tracked tokens", tracked && !/BlackRock|Securitize/.test(withoutList(A.html).replace(/data-[a-z-]+="[^"]*"/g, "")));
  check("A: that list is the token registry, nothing added and nothing left out", JSON.stringify([...tracked.matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((m) => m[1])) ===
    JSON.stringify(Object.values(A.lib.RWA_TOKENS).map((t) => `${t.symbol} · ${t.issuer}`)) && tracked.length > 0, tracked);
  check("A: without a usable record the page says so once, and 'No RWA protocols returned'", (A.html.match(/No asset has a dated research record yet/g) || []).length === 1 &&
    /data-state="insufficient"/.test(A.html) && !/Not scored|Score breakdown|>not scored</.test(A.html) && /No RWA protocols returned/.test(A.html), plain(A.html).slice(0, 400));
  const F = await load({ feed: [], evidence: EVIDENCE });
  check("A: with records on file and no asset picked, renders 'Not scored' and 'No RWA protocols returned'", /Not scored/.test(F.html) &&
    /No RWA protocols returned/.test(F.html) && !/No asset has a dated research record yet/.test(F.html));
  const ev = A.events.find((e) => e.type === "defi:rwa:issuer");
  check("A: downstream event carries issuer null", ev && ev.detail.issuer === null, ev && ev.detail);
}

// ---- B: rows with unknown issuers, category "RWA"; one without TVL; one accidental substring ----
{
  const feed = [
    { name: "Fixture Big Credit", slug: "fixture-big", category: "RWA", tvl: 6e9 },
    { name: "Fixture No TVL Fund", slug: "fixture-notvl", category: "RWA" },
    { name: "Fixture Small Credit", slug: "fixture-small", category: "RWA", tvl: 2e7 },
    { name: "Blondo Fixture Pool", slug: "fixture-blondo", category: "RWA", tvl: 4e9 },   // contains "ondo"
  ];
  const B = await load({ feed });
  check("B: no issuer assigned from unknown rows", B.api.activeIssuer === null, B.api.activeIssuer);
  check("B: no issuer produced by substring inference ('ondo' in a protocol name)", !/Ondo Finance/.test(withoutList(B.html)), withoutList(B.html).match(/Ondo[^<]*/));
  check("B: no usable record at all: the table has no score column", !/Risk Score<\/th>|not scored/.test(B.html) && !/\b\d{3} · (A|B|C|D)/.test(B.html) &&
    (B.html.match(/<th scope="col"/g) || []).length === 3, B.html.match(/<th[^>]*>[^<]*/g));
  const E = await load({ feed, evidence: EVIDENCE });
  check("B: records on file for other protocols: every table row is 'not scored'", (E.html.match(/>not scored</g) || []).length === 4 &&
    /Risk Score<\/th>/.test(E.html) && !/\b\d{3} · (A|B|C|D)/.test(E.html), E.html.match(/not scored/gi));
  check("B: missing TVL displays as unavailable, not $0.00", !/\$0\.00/.test(B.html) && /data-status="unavailable">unavailable/.test(B.html));
  const order = B.api.protocols.map((p) => p.slug);
  check("B: ordered by reported TVL, unknown TVL last", order.join(",") === "fixture-big,fixture-blondo,fixture-small,fixture-notvl", order);
  check("B: the ordering basis is stated", /ordered by reported TVL, unknown TVL last/.test(B.html));
  check("B: total TVL excludes and counts the row without TVL", /1 without reported TVL/.test(B.html));
}

// ---- C: empty feed, wallet whose provider rejects every call -----------------
{
  const C = await load({ feed: [], wallet: "0x" + "c".repeat(40), provider: rejecting });
  check("C: wallet scan is unavailable, not 'scanned, nothing found'", C.api.walletScan.status === "unavailable" &&
    C.api.walletScan.reason === "all_calls_failed", C.api.walletScan);
  check("C: page says the scan is unavailable, with a way to try again and no raw reason", /data-state="unavailable"/.test(C.html) &&
    /The wallet scan did not answer\. That does not mean the wallet is empty\./.test(C.html) && /data-rwa-refresh>Try again</.test(C.html) &&
    !/None of the tracked|all_calls_failed|portfolio_unreachable/.test(C.html), plain(C.html).slice(400, 900));
  check("C: no score", !GRADE_RE.test(C.html) && C.api.activeIssuer === null);
}
{
  const D = await load({ feed: [], wallet: "0x" + "d".repeat(40), provider: zeros });
  check("wallet scanned with every read answered and no balance is observed_zero", D.api.walletScan.status === "observed_zero" &&
    /data-state="no-holdings"/.test(D.html) && /None of the tracked RWA tokens is in this wallet/.test(D.html), D.api.walletScan);
}
{
  let n = 0;
  const flaky = { request: async () => { if (n++ % 2) throw new Error("x"); return "0x" + "0".repeat(64); } };
  const P = await load({ feed: [], wallet: "0x" + "e".repeat(40), provider: flaky });
  check("some reads failing is partial, with the failure count shown", P.api.walletScan.status === "partial" &&
    /data-state="partial"/.test(P.html) && /4 of 8 token reads failed/.test(P.html) && !/None of the tracked/.test(P.html), P.api.walletScan);
}

// ---- The wallet's holdings from GET /api/portfolio ------------------------------
const ADDR = "0x" + "1".repeat(40), ADDR2 = "0x" + "2".repeat(40);
const USDY = "0x96f6ef951840721adbf46ac996b59e0235cb985c", EURS = "0xdb25f211ab05b1c97d595516f45794528a807ad8"; // identity-hygiene: public-contract
const token = (contract, symbol, value_usd, extra) => ({ name: symbol, symbol, chain: "Ethereum", chainId: "ethereum", contract, amount: 5,
  price_usd: value_usd == null ? null : value_usd / 5, value_usd, price_status: value_usd == null ? "unpriced" : "priced", source: "alchemy", ...extra });
const answer = (positions, chain) => ({ success: true, fiat: "USD", updatedAt: "2026-12-26T09:00:00Z", positions,
  chains: [{ chain: "ethereum", chainName: "Ethereum", tokens: positions.map((p) => ({ contract: p.contract })), sources: ["native", "alchemy"], errors: null, ...chain }] });
{
  const { lib } = await load({ feed: [] });
  const read = lib.holdingsFromPortfolio;
  const r = read(answer([token(USDY, "USDY", 40), token(BUIDL.toUpperCase().replace("0X", "0x"), "BUIDL", 900), token(EURS, "EURS", null),
    token("0x" + "9".repeat(40), "BUIDL", 1e6), token(BUIDL, "BUIDL", 7e6, { chainId: "polygon", chain: "Polygon" })]));
  check("holdings: matched by chain and contract, never by symbol; largest value first", r.status === "observed" &&
    r.rows.map((x) => x.symbol + ":" + x.value_usd).join() === "BUIDL:900,USDY:40,EURS:null", r.rows);
  check("holdings: a token without a price keeps its amount and gets no value", r.rows[2].status === "unpriced" && r.rows[2].value_usd === null &&
    r.rows[2].amount === 5 && r.as_of === "2026-12-26T09:00:00Z", r.rows[2]);
  check("holdings: a priced zero stays an observed zero", read(answer([token(USDY, "USDY", 0)])).rows[0].status === "observed_zero");
  check("holdings: amounts in another currency are not passed on as USD", read({ ...answer([token(USDY, "USDY", 40)]), fiat: "EUR" }).rows[0].value_usd === null);
  check("holdings: none of the tracked tokens in a complete answer is observed_zero", read(answer([token("0x" + "9".repeat(40), "UNI", 3)])).status === "observed_zero");
  const lost = read(answer([], { errors: [{ source: "erc20", message: "upstream 503" }] }));
  check("holdings: a chain whose tokens could not be read is unavailable, not empty", lost.status === "unavailable" && lost.reason === "chains_unread" &&
    lost.unread_chains.join() === "Ethereum", lost);
  const part = read(answer([token(USDY, "USDY", 40)], { errors: [{ source: "scan", message: "upstream 503" }] }));
  check("holdings: some tokens of a failed chain are partial, and the chain is named", part.status === "partial" && part.rows.length === 1 &&
    part.unread_chains.join() === "Ethereum", part);
  check("holdings: a failed read of the chain's own coin does not touch its tokens",
    read(answer([token(USDY, "USDY", 40)], { errors: [{ source: "native", message: "x" }] })).status === "observed");
  check("holdings: a chain missing from the answer is unread", read({ ...answer([]), chains: [] }).status === "unavailable");
  const long = { tokens: Array.from({ length: 101 }, (_, i) => ({ contract: i ? "0x" + String(i).padStart(40, "0") : "native" })) };
  check("holdings: a list that may have been cut short is partial, not \"none held\"", read(answer([], long)).status === "partial" &&
    read(answer([], long)).reason === "token_list_cut" && read(answer([], { sources: ["native", "etherscan"] })).status === "partial");
  check("holdings: a list of recently moved tokens only is partial, also when it is empty", read(answer([], { sources: ["native"], token_list: "recent_only" })).reason === "token_list_cut" &&
    read(answer([], { sources: ["native"], token_list: "complete" })).status === "observed_zero");
  check("holdings: a malformed answer is unavailable", [null, {}, { success: false }, { chains: [] }].every((b) => read(b).status === "unavailable"));

  const own = { status: "observed", reason: null, source: "wallet:eth_call", failed_calls: 0, as_of: "2026-12-26T10:00:00Z", rows: [{ address: BUIDL, symbol: "BUIDL", value_usd: null }, { address: USDY, symbol: "USDY", value_usd: null }] };
  const both = lib.completeWith(part, own);
  check("browser wallet: settles an incomplete scan and keeps the values the scan found", both.status === "observed" &&
    both.rows.map((x) => x.symbol + ":" + x.value_usd).join() === "USDY:40,BUIDL:null", both);
  const down = (reason) => ({ status: "unavailable", reason, rows: [], failed_calls: 8 });
  check("browser wallet: failing as well leaves what the scan knows", lib.completeWith(part, down("all_calls_failed")) === part &&
    lib.completeWith(down("rate_limited"), down("all_calls_failed")).reason === "rate_limited" &&
    lib.completeWith(down("rate_limited"), down("wrong_network")).reason === "wrong_network");
}
{
  const S = await load({ feed: [], report: true, page: at("wallet", ADDR), portfolio: answer([token(BUIDL, "BUIDL", 900), token(EURS, "EURS", null)]), provider: holdsBuidl });
  const asked = S.requests.filter((r) => r.url.startsWith("/api/"));
  check("signed in: one read of the wallet's portfolio, for the tracked chains in USD, with the session as on the other pages", asked.length === 1 &&
    asked[0].url === `/api/portfolio?wallet=${ADDR}&fiat=USD&chains=ethereum` && asked[0].credentials === "same-origin", asked);
  const others = S.requests.filter((r) => !r.url.startsWith("/api/"));
  check("the feed and the records are read without cookies", others.length === 2 && others.every((r) => r.credentials === "omit"), others);
  check("signed in: tokens listed with their value, the unpriced one marked", /data-holding="BUIDL"[\s\S]*?\$900/.test(S.html) &&
    /data-holding="EURS"[\s\S]*?data-state="unpriced"/.test(S.html) && S.api.walletScan.wallet === ADDR, plain(S.html).slice(500, 1000));
  check("signed in: values reach the report, an unpriced row keeps none", S.published.holdings.wallet === ADDR && S.published.holdings.status === "observed" &&
    S.published.holdings.rows.map((r) => r.asset + ":" + r.value_usd + ":" + r.status).join() === "BUIDL:900:observed,EURS:null:unpriced", S.published.holdings);
  check("the wallet's answer is announced before the issuer", S.events.map((e) => e.type).join() === "defi:rwa:wallet-scan,defi:rwa:issuer" &&
    S.events[0].detail.wallet === ADDR && S.events[0].detail.scan === S.api.walletScan, S.events.map((e) => e.type));
  await S.api.refresh();
  const again = S.requests.slice(-3);
  check("refresh really reads again: market data, records and wallet, past the browser cache", S.requests.length === 6 &&
    again.every((r) => r.cache === "reload") && ["llama.fi", "rwa-evidence.json", "/api/portfolio"].every((u) => again.some((r) => r.url.includes(u))), S.requests);
}
{
  // What the report gets: whose wallet it is, and the tokens without waiting for the market data.
  const R = await load({ feed: [], report: true, page: at("wallet", ADDR), portfolio: answer([token(BUIDL, "BUIDL", 900)]) });
  const mine = R.published.modules.assetRisk.wallet;
  let feed;
  const late = new Promise((r) => { feed = r; });
  R.window.fetch = async (u) => {
    if (String(u).includes("llama.fi")) await late;
    return new Response(JSON.stringify(String(u).startsWith("/api/portfolio?") ? answer([token(USDY, "USDY", 40)]) : String(u).includes("evidence") ? EVIDENCE_FILE : []), { status: 200 });
  };
  const again = R.api.refresh();
  await new Promise((r) => setTimeout(r, 20));
  const early = R.published.holdings.rows.map((r) => r.asset).join();
  feed();
  await again;
  check("the wallet's tokens reach the report before the market data has answered", early === "USDY", early);
  await R.go(at("signed-out"));
  check("the score in the report names the wallet it was read for, or none", mine === ADDR && R.published.modules.assetRisk.wallet === null, [mine, R.published.modules.assetRisk]);
}
{
  let asked = 0;
  const counting = { request: async (r) => { asked++; return holdsBuidl.request(r); } };
  await load({ feed: [], page: at("wallet", ADDR), portfolio: answer([]), provider: counting });
  check("browser wallet: not asked when the scan answered in full", asked === 0, asked);
  const X = await load({ feed: [], page: at("wallet", ADDR), portfolio: { status: 500 }, provider: counting });
  check("browser wallet: asked when the scan failed; a balance without a price is unpriced", asked === 8 && X.api.walletScan.status === "observed" &&
    X.api.walletScan.rows[0].value_usd === null && /data-state="unpriced"/.test(X.html), X.api.walletScan);
  const L = await load({ feed: [], page: at("wallet", ADDR), portfolio: { status: 429, body: { success: false, error: "rate_limited" } } });
  check("too many reads: said in words, with what to do", /There were too many wallet reads in the last minute\. Wait a minute, then try again\./.test(L.html) &&
    !/rate_limited|None of the tracked/.test(L.html) && L.api.walletScan.reason === "rate_limited", plain(L.html).slice(400, 900));
  const elsewhere = { request: async ({ method }) => (method === "eth_chainId" ? "0x89" : "0x") };
  const N = await load({ feed: [], page: at("wallet", ADDR), portfolio: { status: 500 }, provider: elsewhere });
  check("browser wallet on another network: no balance was read, and the page says how to go on", N.api.walletScan.status === "unavailable" &&
    N.api.walletScan.reason === "wrong_network" && /Switch it to Ethereum, then try again/.test(N.html) && !/None of the tracked/.test(N.html), N.api.walletScan);
  const nocode = { request: async ({ method }) => (method === "eth_chainId" ? "0x1" : "0x") };
  const Z = await load({ feed: [], page: at("wallet", ADDR), portfolio: { status: 500 }, provider: nocode });
  check("an empty eth_call answer is a failed read, not a zero balance", Z.api.walletScan.status === "unavailable" && Z.api.walletScan.reason === "all_calls_failed", Z.api.walletScan);
}

// ---- Which wallet, and what the page says without one ----------------------------
{
  const P = await load({ feed: [], report: true, page: at("checking"), portfolio: answer([token(BUIDL, "BUIDL", 900)]) });
  check("session being checked: the wallet card says so, the market data is there, no wallet is read and nothing is reported", /data-state="loading"[\s\S]*Checking whether you are signed in/.test(P.html) &&
    !/data-holding=|Sign in</.test(P.html) && /Top RWA market data/.test(P.html) && !P.requests.some((r) => r.url.startsWith("/api/")) &&
    !P.published.modules.assetRisk && P.published.holdings === null && P.events.length === 0, { html: plain(P.html), p: P.published });
  const then = await P.go(at("wallet", ADDR));
  check("then the wallet, without a reload", /data-holding="BUIDL"/.test(then) && P.published.modules.assetRisk.status === "insufficient", plain(then).slice(400, 800));
  const out = await P.go(at("signed-out"));
  check("signed out: sign in to see the wallet, market data stays", /data-state="signed-out"/.test(out) && /class="defi-btn defi-btn--primary">Sign in</.test(out) &&
    /Top RWA market data/.test(out) && !/data-holding=|0x1111/.test(out), plain(out).slice(400, 900));
  const link = await P.go(at("none-linked"));
  check("no linked wallet: a button to link one", /data-state="empty"/.test(link) && /data-link-wallet>Link a wallet</.test(link) && !/None of the tracked/.test(link), plain(link).slice(400, 900));
  const lost = await P.go(at("unreadable"));
  check("account not readable: not \"signed out\", not empty", /We could not check your account/.test(lost) && /data-rwa-refresh>Try again</.test(lost) &&
    !/Sign in|None of the tracked/.test(lost), plain(lost).slice(400, 900));
  check("no codes in any of these texts", ![then, out, link, lost].some((h) => /no_wallet_connected|no_linked_wallet|account_unreadable|no_provider/.test(h)));
}
{
  // A refresh asked for while a read is under way must not be answered by that read.
  let release;
  const first = new Promise((r) => { release = r; });
  const loading = load({ feed: [], page: at("wallet", ADDR), portfolio: (n) => (n === 1 ? first : answer([token(USDY, "USDY", 40)])) });
  const started = await Promise.race([loading, new Promise((r) => setTimeout(() => r("waiting"), 30))]);
  check("fixture: the first read is still open", started === "waiting", started);
  release(answer([token(BUIDL, "BUIDL", 900)]));
  const R = await loading;
  let open, turn;
  const gate = new Promise((r) => { open = r; }), reached = new Promise((r) => { turn = r; });
  let n = 0;
  R.window.fetch = async (u) => {
    if (!String(u).startsWith("/api/portfolio?")) return new Response(JSON.stringify(String(u).includes("evidence") ? EVIDENCE_FILE : []), { status: 200 });
    n++;
    if (n === 1) { turn(); await gate; }
    return new Response(JSON.stringify(n === 1 ? answer([token(BUIDL, "BUIDL", 900)]) : answer([token(USDY, "USDY", 40)])), { status: 200 });
  };
  const one = R.api.refresh();
  await reached;
  const two = R.api.refresh();
  open();
  await Promise.all([one, two]);
  check("refresh during a read runs once more after it, and the later answer stands", n === 2 && /data-holding="USDY"/.test(R.read()) && !/data-holding="BUIDL"/.test(R.read()), n);
}
{
  // The answer for a wallet that is no longer shown is dropped.
  let release;
  const slow = new Promise((r) => { release = r; });
  const W = await load({ feed: [], page: at("checking"), report: true, portfolio: (n, url) => (url.includes(ADDR2) ? answer([token(USDY, "USDY", 40)]) : slow) });
  const firstShown = W.go(at("wallet", ADDR));
  await new Promise((r) => setTimeout(r, 10));
  const second = W.go(at("wallet", ADDR2));
  release(answer([token(BUIDL, "BUIDL", 900)]));
  await Promise.all([firstShown, second]);
  check("wallet switched during a read: only the new wallet is shown and reported", /data-holding="USDY"/.test(W.read()) && !/BUIDL"/.test(W.read()) &&
    W.api.walletScan.wallet === ADDR2 && W.published.holdings.wallet === ADDR2 &&
    W.events.filter((e) => e.type === "defi:rwa:wallet-scan").every((e) => e.detail.wallet === ADDR2), W.api.walletScan);
}

{
  // The wallet is slow: the market data does not wait, and another wallet does not either.
  const never = new Promise(() => {}), slow = (n, url) => (url.includes(ADDR2) ? answer([token(USDY, "USDY", 40)]) : never);
  const feed = [{ name: "Fixture Big Credit", slug: "fixture-big", category: "RWA", tvl: 6e9 }];
  const W = await load({ feed, page: at("checking"), report: true, portfolio: slow });
  W.go(at("wallet", ADDR));
  await new Promise((r) => setTimeout(r, 20));
  const early = W.read();
  check("wallet not read yet: the market data is shown, the wallet card says that it is being read, nothing is reported",
    /Fixture Big Credit/.test(early) && /Reading the tokens in this wallet/.test(early) && !/None of the tracked|data-holding=/.test(early) && W.published.holdings === null && !W.published.modules.assetRisk && W.events.length === 0, plain(early).slice(0, 900));
  const done = await Promise.race([W.go(at("wallet", ADDR2)), new Promise((r) => setTimeout(() => r(null), 200))]);
  check("wallet switched while the first never answers: the new one is read at once", !!done && /data-holding="USDY"/.test(done) && W.published.holdings.wallet === ADDR2, done && plain(done).slice(0, 600));
  const E = await load({ feed, evidence: EVIDENCE, page: at("checking"), portfolio: slow });
  E.go(at("wallet", ADDR));
  await new Promise((r) => setTimeout(r, 20));
  check("wallet not read yet, records on file: no score and no \"no asset selected\"", /Looking for a tracked token in your wallet/.test(E.read()) && !/No asset is selected|Not scored/.test(E.read()), plain(E.read()).slice(0, 400));
}
{
  // Refresh while the session service hangs: the page gives up on it and says so.
  const R = await load({ feed: [], page: at("unreadable") });
  const timers = [];
  R.window.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  R.window.DefiAuth = { refresh: () => new Promise(() => {}) };
  const done = R.api.refresh().then(() => "done");
  await new Promise((r) => setTimeout(r, 5));
  const wait = timers.find((t) => t.ms <= 15000);
  if (wait) wait.fn();
  const end = await Promise.race([done, new Promise((r) => setTimeout(() => r("waiting"), 200))]);
  check("refresh with a session check that never answers comes to an end", end === "done" && /We could not check your account/.test(R.read()), { end, timers: timers.map((x) => x.ms) });
}

// ---- Feed error keeps its error card -----------------------------------------
{
  const E = await load({ feed: { error: "x" }, feedStatus: 500 });
  check("feed HTTP error: error card, no issuer", /Could not load RWA data/.test(E.html) && E.api.activeIssuer === null);
  const M = await load({ feed: { not: "an array" } });
  check("feed malformed body: error card, not an empty market", /Could not load RWA data/.test(M.html) && !/No RWA protocols returned/.test(M.html));
  const W = await load({ feed: {}, feedStatus: 503, page: at("wallet", ADDR), portfolio: answer([token(BUIDL, "BUIDL", 900)]) });
  check("market data down: the wallet is still shown", /Could not load RWA data/.test(W.html) && /data-holding="BUIDL"/.test(W.html) && !/feed_http/.test(W.html));
}

// ---- Evidence rule (pure) ------------------------------------------------------
const { lib } = await load({ feed: [] });
{
  const s = lib.scoreAsset({ record: FULL, tvl: 3e9, tvl_as_of: "2026-11-30T00:00:00Z", now: NOW, max_age_days: 365 });
  // 300 + tvl 115 + issuer 90 + nav 48 + redemption 90 + custody 48 + oracle 20
  check("all five dated factors + TVL: score published", s.status === "observed" && s.score === 711 && s.grade === "A-" &&
    s.coverage === 1, { status: s.status, score: s.score, grade: s.grade });
  check("each factor carries its date and source", s.factors.every((f) => f.as_of && f.source), s.factors);
  {
    const read = "2026-12-09T12:34:56.789Z";
    const shown = lib.buildHtml({ page: { status: "wallet", wallet: "0x" + "1".repeat(40) }, scan: { status: "observed_zero", rows: [] }, feed: null, evidence: EVIDENCE, usable: 3, primary: { record: FULL, symbol: "FIXT" },
      scored: lib.scoreAsset({ record: FULL, tvl: 3e9, tvl_as_of: read, now: NOW }) });
    const row = (key) => (new RegExp(`data-factor="${key}"[\\s\\S]*?margin-top:3px">([\\s\\S]*?)</div>`).exec(shown) || [])[1];
    check("the breakdown gives the day of each factor and names its source, without a time or a code",
      row("tvl") === `as of <time datetime="${read}">2026-12-09</time> · DeFiLlama` && row("issuer") === `as of <time datetime="2026-10-01">2026-10-01</time> · fixture://doc/strong` &&
      !/defillama:/.test(shown), [row("tvl"), row("issuer")]);
  }
}
{
  const s = lib.scoreAsset({ record: NO_ORACLE, tvl: 3e9, now: NOW });
  const o = s.factors.find((f) => f.key === "oracle");
  check("missing oracle evidence: oracle insufficient, no points, despite a strong issuer", o.status === "insufficient" && o.points === null, o);
  check("missing oracle evidence: score, grade and tier withheld, missing listed", s.status === "partial" && s.score === null &&
    s.grade === null && s.tier === null && s.missing.map((m) => m.key).join() === "oracle", s);
}
{
  const s = lib.scoreAsset({ record: EXPIRED, tvl: 3e9, now: NOW });
  const o = s.factors.find((f) => f.key === "oracle");
  check("expired review date: factor stale, flagged, not counted", o.status === "stale" && o.reason === "review_expired" && o.points != null, o);
  check("expired review date: overall withheld with reason evidence_stale", s.score === null && s.reason === "evidence_stale", s);
}
{
  const s = lib.scoreAsset({ record: null, tvl: 6e9, now: NOW });
  check("no record: insufficient beyond TVL; category earns no redemption points", s.status === "partial" &&
    s.factors.find((f) => f.key === "redemption").points === null && s.reason === "no_evidence_record", s.status);
  const t = lib.scoreAsset({ record: FULL, tvl: null, now: NOW });
  check("missing TVL: tvl factor unavailable, score withheld", t.factors[0].status === "unavailable" && t.score === null, t.factors[0]);
  const bad = lib.scoreAsset({ record: { factors: { issuer: { rating: "strong", source: "x" } } }, tvl: 1e9, now: NOW });
  check("a record without a date earns nothing", bad.factors.find((f) => f.key === "issuer").reason === "evidence_incomplete");
  const fut = lib.scoreAsset({ record: { factors: { issuer: fac("strong", "2027-12-01") } }, tvl: 1e9, now: NOW });
  check("a future-dated record earns nothing", fut.factors.find((f) => f.key === "issuer").reason === "evidence_future_dated");
}
{
  // S02-35: custody evidence alone never yields oracle diagnostics or points.
  const c = lib.scoreAsset({ record: { issuer: "Fixture Custody Only", factors: { custody: fac("strong") } }, tvl: 3e9, now: NOW });
  const o = c.factors.find((f) => f.key === "oracle"), cu = c.factors.find((f) => f.key === "custody");
  check("custody-only evidence: custody counted, oracle insufficient with no points or rating (S02-35)",
    cu.status === "observed" && cu.points != null && o.status === "insufficient" && o.points === null && !o.rating, { cu, o });
  check("custody-only evidence: score, grade and tier withheld", c.score === null && c.grade === null && c.tier === null, c);
  // S02-36: the redemption factor keeps its own dated citation, not the issuer's.
  const rg = lib.scoreAsset({ record: { issuer: "Fixture Issuer Five", factors: { issuer: fac("strong", "2026-03-01"),
    redemption: { rating: "weak", as_of: "2026-11-15", review_by: "2027-05-15", source: "fixture://doc/redemption-gate-notice" } } },
    tvl: 3e9, now: NOW });
  const rf = rg.factors.find((f) => f.key === "redemption"), isf = rg.factors.find((f) => f.key === "issuer");
  check("redemption restriction keeps its own as_of and source, distinct from the issuer factor (S02-36)",
    rf.source === "fixture://doc/redemption-gate-notice" && String(rf.as_of).startsWith("2026-11-15") &&
    isf.source !== rf.source && !String(isf.as_of).startsWith("2026-11-15"), { rf, isf });
  // S02-N37: an expired redemption review and an active (dated, current) restriction keep separate reasons.
  const base = { issuer: fac("strong"), nav: fac("strong"), custody: fac("strong"), oracle: fac("strong") };
  const exp = lib.scoreAsset({ record: { issuer: "Fixture Issuer Six", factors: { ...base,
    redemption: fac("strong", "2025-01-01", "2026-01-01") } }, tvl: 3e9, now: NOW });
  const act = lib.scoreAsset({ record: { issuer: "Fixture Issuer Six", factors: { ...base,
    redemption: { rating: "weak", as_of: "2026-11-15", review_by: "2027-05-15", source: "fixture://doc/redemption-gate-notice" } } }, tvl: 3e9, now: NOW });
  const er = exp.factors.find((f) => f.key === "redemption"), ar = act.factors.find((f) => f.key === "redemption");
  check("expired redemption review: stale with review_expired, overall withheld as evidence_stale (S02-N37)",
    er.status === "stale" && er.reason === "review_expired" && exp.score === null && exp.reason === "evidence_stale", { er, s: exp.reason });
  check("active redemption restriction: observed and counted at its own rating, not a staleness reason",
    ar.status === "observed" && ar.reason !== "review_expired" && typeof act.score === "number" && ar.points < er.points, { ar, er });
  // S02-N33: a known issuer with no NAV (valuation) evidence withholds the figure.
  const noNav = lib.scoreAsset({ record: { issuer: "Fixture Issuer Seven", factors: { issuer: fac("strong"), redemption: fac("strong"),
    custody: fac("strong"), oracle: fac("strong") } }, tvl: 3e9, now: NOW });
  const nf = noNav.factors.find((f) => f.key === "nav");
  check("known issuer without valuation evidence: NAV insufficient, no points, score/grade/tier withheld (S02-N33)",
    nf.status === "insufficient" && nf.points === null && noNav.score === null && noNav.grade === null && noNav.tier === null &&
    noNav.missing.some((m) => m.key === "nav"), { nf, noNav });
  // S02-37: a known issuer whose observations are all ineligible (expired, future-dated, undated).
  const none = lib.scoreAsset({ record: { issuer: "Fixture Issuer Four", factors: {
    issuer: fac("strong", "2025-01-01", "2026-01-01"), nav: fac("strong", "2027-12-01"),
    redemption: { rating: "strong", source: "fixture://doc/undated" } } }, tvl: 3e9, now: NOW });
  const ev = none.factors.filter((f) => f.from !== "feed" && f.key !== "tvl");
  check("known issuer, no eligible observations: no evidence factor earns points, nothing scored (S02-37)",
    none.score === null && none.grade === null && none.tier === null && none.status !== "observed" &&
    ev.every((f) => f.status !== "observed"), none);
}

// ---- With evidence on file -------------------------------------------------------
{
  const feed = [
    { name: "Fixture Full", slug: "fixture-full", category: "RWA", tvl: 3e9 },
    { name: "Fixture Partial", slug: "fixture-partial", category: "RWA", tvl: 2e9 },
    { name: "Fixture Unknown", slug: "fixture-unknown", category: "RWA", tvl: 9e9 },
  ];
  const R = await load({ feed, evidence: EVIDENCE, report: true });
  check("market view picks the first row with an evidence record, issuer from the record", R.api.activeIssuer === "Fixture Issuer One" &&
    R.api.result.status === "observed", { issuer: R.api.activeIssuer, status: R.api.result && R.api.result.status });
  check("table: evidenced row scored, partial row 'partial evidence', unknown row 'not scored'",
    /711 · A-/.test(R.html) && /partial evidence/.test(R.html) && />not scored</.test(R.html));
  check("assetRisk published to the report as observed with its value", R.published.modules.assetRisk &&
    R.published.modules.assetRisk.status === "observed" && R.published.modules.assetRisk.value === 711, R.published.modules.assetRisk);
  check("no holdings published without a wallet", R.published.holdings === null);

  const H = await load({ feed, evidence: EVIDENCE, report: true, wallet: "0x" + "f".repeat(40), provider: holdsBuidl });
  check("held token: issuer from the token registry, evidence by token address", H.api.activeIssuer === "BlackRock / Securitize" &&
    H.api.result.status === "observed" && H.api.walletScan.status === "observed", { i: H.api.activeIssuer, s: H.api.walletScan.status });
  check("holdings published as unpriced rows (raw balance is not a dollar value)", H.published.holdings &&
    H.published.holdings.status === "observed" && H.published.holdings.rows.length === 1 &&
    H.published.holdings.rows[0].status === "unpriced" && H.published.holdings.rows[0].value_usd === null, H.published.holdings);
  check("walletScan rows feed #122 unchanged (symbol, issuer, no value)", H.api.walletAssets[0].symbol === "BUIDL" && H.api.walletAssets[0].value_usd === null);

  const W = await load({ feed: [], evidence: EVIDENCE, report: true });
  check("withheld score is published as insufficient with value null", W.published.modules.assetRisk.status === "insufficient" &&
    W.published.modules.assetRisk.value === null && W.published.modules.assetRisk.reason === "no_asset_selected", W.published.modules.assetRisk);
  const U = await load({ feed, evidence: { nope: true }, report: true });
  check("malformed evidence file: nothing rated, no issuer", U.api.activeIssuer === null && !/\d{3} · A/.test(U.html));
  check("malformed evidence file: \"could not be loaded\", never \"no record yet\"", /The research records could not be loaded/.test(U.html) &&
    !/No asset has a dated research record yet/.test(U.html) && U.published.modules.assetRisk.status === "unavailable", U.published.modules.assetRisk);
  check("usable records: a dated factor counts, a file that was not read is not zero", U.lib.usableRecords(U.lib.normEvidence(EVIDENCE), NOW) === 3 &&
    U.lib.usableRecords(U.lib.normEvidence(EVIDENCE_FILE), NOW) === 0 && U.lib.usableRecords(U.lib.normEvidence({ nope: true }), NOW) === null &&
    U.lib.usableRecords(U.lib.normEvidence({ assets: [{ factors: { issuer: { rating: "strong", source: "x" } } }] }), NOW) === 0);
}

// ---- Shipped dataset and wording ---------------------------------------------------
{
  const e = lib.normEvidence(EVIDENCE_FILE);
  check("shipped rwa-evidence.json is valid and has no unreviewed records (interim: all not rated)",
    EVIDENCE_FILE.schema === "rwa-evidence/1" && e.status === "observed_zero", e);
  // The subtitle and the banner are written for what is published today. The
  // first dated record turns this red: then both texts change with it.
  const none = lib.usableRecords(e, Date.now()) === 0;
  const page = fs.readFileSync(new URL("../dashboard/rwa-asset-score.html", import.meta.url), "utf8");
  const subtitle = (page.match(/^dashboard_subtitle:\s*(.*)$/m) || [])[1] || "";
  const banner = JSON.parse(fs.readFileSync(new URL("../assets/data/rwa-provenance.json", import.meta.url), "utf8")).modules["rwa-asset-score"];
  check("the subtitle says no asset has a score exactly while no record is usable", /No asset has a score yet, because the research records behind it are under review\./.test(subtitle) === none, { subtitle, none });
  check("the banner without records says none is published, the other one does not", /None is published yet, so no asset has a score\./.test(banner.detail_without_records) &&
    !/None is published yet/.test(banner.detail) && page.includes('data-usable-records=""'), banner);
  check("no source line awards points by issuer name or category", !/CATEGORY_BOOST|TRUSTED_ISSUERS|issuerPts >= 90/.test(SRC));
  check("no default issuer fallback in the source", !/name:\s*"BlackRock BUIDL"|\|\|\s*\{\s*name:\s*"BlackRock/.test(SRC));
  check("no wording implies a guarantee", !/guarantee[sd]? (of )?accura|guaranteed/i.test(SRC));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
