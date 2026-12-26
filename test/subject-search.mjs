// Subject search and breadcrumb trail (#536), without a browser.
//
// The search runs against the real /api/v1 handlers (worker/handlers/v1/
// assets.js and ratings.js) over the #152 registry fixtures, and against the demo
// directory, so a renamed field breaks this suite and not the page. Failures are fed in
// through a stub fetch: a failed read must never read as "not found".
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { handleV1Directory } from "../worker/handlers/v1/assets.js";
import { handleV1Ratings } from "../worker/handlers/v1/ratings.js";
import { applyEvent, mintRegistryId } from "../worker/lib/registry-lifecycle.js";
import { createEntity, addRelationship, addName } from "../worker/lib/registry.js";
import "../assets/js/subject-search-demo-data.js";
import { build } from "../scripts/search-directory-fixture.mjs";
import { suiteResult } from "./lib/suite-result.mjs";
import "../assets/js/api-client.js";
import "../assets/js/asset-bands.js";
import "../assets/js/subject-search.js";
import "../assets/js/subject-search-demo.js";
import "../assets/js/threshold-rule.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
// The breadcrumb's inline script (#536), run as the page runs it.
const crumbs = fs.readFileSync(new URL("../_includes/research-crumbs.html", import.meta.url), "utf8");
new Function(crumbs.slice(crumbs.indexOf("<script>") + "<script>".length, crumbs.lastIndexOf("</script>")))();
const { DefiApi, DefiSubjectSearch: S, DefiSearchDemo: Demo, DefiTrail: Trail, DefiThresholdRule: Rule } = globalThis;
const ids = (r) => r.items.map((i) => i.id);

/* ---------- parse ---------- */
const AST = "ast_" + "0".repeat(25) + "1", ADDR = "0x" + "ab".repeat(20);
for (const [text, kind] of [["", "empty"], ["   ", "empty"], [AST, "id"], [AST.toUpperCase(), "id"], ["col_" + "0".repeat(26), "id"], ["ent_" + "0".repeat(26), "entity"],
  ["prt_" + "0".repeat(26), "unserved"], ["dep_" + "0".repeat(26), "unserved"], ["ast_123", "invalid"], ["0x1234", "invalid"], [ADDR, "address"],
  ["eip155:1/erc20:" + ADDR, "contract"], ["coingecko:aave", "provider"], ["KEL", "text"], ["Kelvin Labs", "text"], ["x".repeat(121), "invalid"]]) {
  check(`parse ${JSON.stringify(text.slice(0, 30))} → ${kind}`, S.parse(text).kind === kind, S.parse(text));
}
check("a name with a space is not tried as a ticker", S.parse("Kelvin Labs").ticker === null);
check("a leading $ is dropped from a ticker", S.parse("$KEL").ticker === "KEL");

/* ---------- the real API ---------- */
const FX = (n) => JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/registry-lifecycle", n), "utf8"));
const T0 = 1700000000000, NOW = T0 + 30 * 86400000;
const db = new D1(path.join(root, "migrations"));
const files = fs.readdirSync(path.join(root, "test/fixtures/registry-lifecycle")).filter((f) => /^0[1-4]-.*\.json$/.test(f)).sort();
const F = {};
for (const f of files) {
  const j = FX(f); F[j.name] = j;
  for (const e of j.events) { const r = await applyEvent(db, e); if (!["applied", "no-op"].includes(r.status)) throw new Error(f + JSON.stringify(r)); }
}
const { A, B } = F["01-ticker-collision"].ids, RED = F["03-redenomination"].ids;
const prov = (tag) => ({ sourceRef: "steward", observedAt: T0, recordedAt: T0 + 1000, recordedBy: "steward:fixture", evidenceLocator: "fixture:subject-search#" + tag });
const ENT = await mintRegistryId(db, "entity");
await createEntity(db, { id: ENT, kind: "issuer", validFrom: T0 }, prov("e1"), { reason: "issuer", eventKey: "ss:e1" });
await addName(db, { subjectId: ENT, nameKind: "display_name", value: "Fixture Issuer", validFrom: T0 }, prov("e2"), { reason: "name", eventKey: "ss:e2" });
await addRelationship(db, { kind: "issued_by", fromId: A, toId: ENT, validFrom: T0 }, prov("e3"), { reason: "link", eventKey: "ss:e3" });
const fetchReal = async (url) => {
  const ask = [new Request("https://defiscoring.test" + url), { HEALTH_DB: db }, { now: () => NOW }];
  return (await handleV1Ratings(...ask)) || handleV1Directory(...ask);
};
const envl = (data, status) => ({ data, status, meta: { schema_version: "1.0.0", as_of: null, generated_at: "x" }, links: { self: "/" } });
const stub = (fn) => DefiApi.create({ mode: "live", fetch: async (u) => { const [s, b, h] = fn(u); return new Response(JSON.stringify(b), { status: s, headers: h }); } });
const live = DefiApi.create({ mode: "live", fetch: fetchReal });
// Both assets hold ABC only between day 1 and day 3 of the fixture.
const shared = DefiApi.create({ mode: "live", fetch: async (url) => handleV1Directory(new Request("https://defiscoring.test" + url), { HEALTH_DB: db }, { now: () => T0 + 1.5 * 86400000 }) });
{
  const r = await S.lookup(shared, "ABC");
  check("a shared ticker lists every holder", r.state === "found" && ids(r).includes(A) && ids(r).includes(B), r);
  check("…says how many use it and asks the reader to choose", /^2 assets use the ticker /.test(r.message) && /Choose the one you mean/.test(r.message), r.message);
  check("…and the answer carries no chosen subject", !("selected" in r) && r.items.length >= 2, r);
  check("every result has a type and an identifier", r.items.every((i) => i.type === "asset" && /^ast_/.test(i.id) && /class="ss-type">Asset</.test(S.itemHtml(i)) && S.itemHtml(i).includes(i.id)));
}
{
  const r = await S.lookup(live, RED.A);
  check("a retired identifier is found, with its replacement", r.state === "found" && r.items[0].retired && r.items[0].retired.successor === RED.S, r);
  check("…and the replacement is linked, not opened", S.itemHtml(r.items[0]).includes('href="/research/asset/?id=' + RED.S + '"') && r.items.length === 1);
}
{
  const r = await S.lookup(live, ENT);
  check("an issuer is typed, and its assets follow it", r.items[0].type === "entity" && r.items[0].name === "Fixture Issuer" && ids(r)[1] === A && r.items[0].href === null, r);
}
{
  const M = F["02-contract-migration"].ids, chain = "eip155:" + M.CHAIN, addr = M.C2;
  const r = await S.lookup(live, chain + "/erc20:" + addr);
  check("a contract resolves to its asset", ids(r)[0] === M.A && !r.items[0].note, r);
  const gone = await S.lookup(live, chain + "/erc20:" + M.C1);
  check("a retired contract finds its asset and says the contract is retired", ids(gone)[0] === M.A && /was retired on \d{4}-\d\d-\d\d/.test(gone.items[0].note), gone);
  const w = await S.lookup(live, addr);
  check("a bare address lists the asset, the chain it is on, and the wallet reading", ids(w)[0] === M.A && w.items[0].note === `Uses this address on ${chain}.` && w.items[1].type === "wallet" && w.items[1].href.endsWith(addr.toLowerCase()), w);
  const old = await S.lookup(live, M.C1);
  check("a bare retired address says the contract is retired", ids(old)[0] === M.A && /was retired on \d{4}-\d\d-\d\d/.test(old.items[0].note), old);
}
{
  // Exact names: issuers and protocols, which /assets?q= never lists.
  const PRT = await mintRegistryId(db, "protocol");
  await addName(db, { subjectId: PRT, nameKind: "display_name", value: "Fixture Protocol", validFrom: T0 }, prov("p2"), { reason: "name", eventKey: "ss:p2" });
  const e = await S.lookup(live, "fixture issuer");
  check("an issuer is found by its name, in any case, with its assets", e.state === "found" && ids(e).join() === [ENT, A].join() && e.message === "2 matches.", e);
  const p = await S.lookup(live, "Fixture Protocol");
  check("a protocol is found by its name, and says it has no page", p.state === "found" && ids(p).join() === PRT && p.items[0].type === "protocol" && /no page of their own/.test(S.itemHtml(p.items[0])) && !/<a /.test(S.itemHtml(p.items[0])), p);
  check("part of an issuer's name is not claimed as a match", (await S.lookup(live, "Fixture Iss")).state === "none");
}
{
  const M = F["02-contract-migration"].ids, chains = [101, 102].map((n) => `eip155:${n}`), asked = [];
  const both = stub((u) => { asked.push(u); const q = new URL(u, "https://x.test");
    if (q.pathname !== "/api/v1/resolve") return [200, envl({ subject: { subject_type: "asset", subject_id: M.A }, id: M.A, status: "active", display_name: "Two", ticker: "TWO" }, "populated")];
    return [200, envl({ by: "address", resolution: q.searchParams.get("standard") === "erc20" ? "resolved" : "not-found", tombstone: null,
      candidates: q.searchParams.get("standard") === "erc20" ? [{ id: M.A, matches: [...chains.map((chain) => ({ chain, resolution: "resolved" })), { chain: "eip155:1", resolution: "tombstoned" }] }] : [] }, "populated")]; });
  const r = await S.lookup(both, ADDR);
  check("an address on two chains is one result naming both, without the chain it was retired on", r.items.length === 2 && r.items[0].note === `Uses this address on ${chains.join(", ")}.`, r);
  check("…asked once per token standard, not once per chain", asked.filter((u) => u.includes("/resolve")).length === 3 && asked.every((u) => !u.includes("chain=")), asked);
}
{
  const r = await S.lookup(live, ADDR);
  check("an unknown address says no chain has it, and is offered as a wallet", r.items.length === 1 && r.items[0].type === "wallet" && /^No asset in the directory uses this contract address, on any EVM chain\./.test(r.message), r);
  for (const t of ["zzz-none", "coingecko:none", AST]) { const n = await S.lookup(live, t); check(`${t}: not found is "none", and claims no more than the directory`, n.state === "none" && !n.items.length && /not every asset that exists/.test(n.message), n); }
  const d = await S.lookup(live, RED.S, { asOf: "2026-12-01" });
  check("a result opens at the date of the page it was found from", d.items[0].href === "/research/asset/?id=" + RED.S + "&as_of=2026-12-01", d.items);
}

{
  // Twelve assets match, ten are sent, and an issuer has exactly this name: 11 shown of 13.
  const asset = (i) => ({ subject: { subject_type: "asset", subject_id: "ast_" + String(i).padStart(26, "0") }, id: "ast_" + String(i).padStart(26, "0"), status: "active", display_name: "Mercury " + i, ticker: "M" + i });
  const long = stub((u) => {
    const q = new URL(u, "https://x.test");
    if (q.pathname === "/api/v1/assets") { const b = envl(Array.from({ length: 10 }, (_, i) => asset(i)), "populated"); b.meta.coverage = { matched: 12 }; return [200, b]; }
    if (q.pathname.startsWith("/api/v1/entities/")) return [200, envl({ id: ENT, display_name: "Mercury", legal_name: null, assets: [] }, "populated")];
    return [200, envl({ by: "x", resolution: "not-found", tombstone: null, candidates: q.searchParams.has("name") ? [{ id: ENT }] : [] }, "populated")];
  });
  const r = await S.lookup(long, "Mercury");
  check("a cut list counts the issuer it added, and the exact name comes first", r.items[0].id === ENT && /^Showing 11 of 13 matches/.test(r.message), r.message);
}

/* ---------- failures are not "not found" ---------- */
const down = [503, envl({ error: { code: "registry_unavailable", message: "x" } }, "unavailable")];
{
  const all = stub(() => down);
  for (const t of ["KEL", AST, ENT, "coingecko:aave", "eip155:1/erc20:" + ADDR]) { const r = await S.lookup(all, t); check(`${t.slice(0, 20)}: API down is unavailable, never "none"`, r.state === "unavailable" && /does not mean the subject is missing/.test(r.message), r); }
  const a = await S.lookup(all, ADDR);
  check("address with the API down: does not say no asset uses it", !/No asset in the directory/.test(a.message) && a.items[0].type === "wallet", a);
  const half = stub((u) => (u.includes("/resolve") ? down : [200, envl([{ subject: { subject_type: "asset", subject_id: AST }, id: AST, display_name: "Half", ticker: "HLF", status: "active" }], "populated")]));
  const h = await S.lookup(half, "HLF");
  check("half the search down: results shown and called incomplete", h.items.length === 1 && /may be incomplete/.test(h.message), h);
  const rl = await S.lookup(stub(() => [429, envl({ error: { code: "rate_limited", message: "x" } }, "error"), { "retry-after": "7" }]), "KEL");
  check("rate limited: says when to try again", rl.state === "unavailable" && /7 seconds/.test(rl.message), rl);
  const evil = S.itemHtml({ type: "asset", id: AST, name: '<img src=x onerror="1">', ticker: "<b>", href: null, rating: { value: "<img>", band: "low", as_of: "<img>" } });
  check("names, tickers and rating fields are escaped", !/<img|<b>/.test(evil), evil);
}

/* ---------- the rating beside each asset ---------- */
const line = (it) => (/<span class="ss-rating">((<span>[^<]*<\/span>( · )?)+)<\/span>/.exec(S.itemHtml(it)) || ["", ""])[1].replace(/<[^>]+>/g, "");
{
  const HLF = { subject: { subject_type: "asset", subject_id: AST }, id: AST, display_name: "Half", ticker: "HLF", status: "active" };
  const asked = [];
  // The directory finds HLF; `ratings` is what GET /api/v1/ratings answers.
  const withRatings = (ratings) => stub((u) => { if (!u.includes("/ratings")) return u.includes("/resolve") ? [404, envl({ error: { code: "not_found", message: "x" } }, "error")] : [200, envl([HLF], "populated")]; asked.push(u); return ratings; });
  const row = (x) => ({ subject: { subject_type: "asset", subject_id: AST }, status: "rated", value: 29, band: "moderate", withheld_reason: null, as_of: "2026-12-01T00:00:00Z", ...x });
  const one = async (ratings, opts) => { const r = await S.lookup(withRatings(ratings), "HLF", opts); return { state: r.state, n: r.items.length, line: line(r.items[0]) }; };
  const list = (rows, next) => [200, { ...envl(rows, "populated"), links: { self: "/", ...(next ? { next } : {}) } }];
  let r = await one(list([row()]));
  check("a rated asset shows its severity, its unit, its band and its date", r.line === "29/100 risk severity · Moderate risk · as of 2026-12-01", r);
  r = await one(list([row({ status: "withheld", value: null, band: null, withheld_reason: "override_withholding" })]));
  check("a held rating is not scored, without a number or a code", r.line === "Not scored · as of 2026-12-01", r);
  r = await one(list([row({ band: "unheard_of" })]));
  check("a band this page has no word for is left out, not printed", r.line === "29/100 risk severity · as of 2026-12-01", r);
  r = await one(list([row({ critical_condition: { state: "active", codes: ["oracle_failure", "issuer_insolvency"] } })]));
  check("a critical condition is named beside the figure", r.line === "29/100 risk severity · Moderate risk · as of 2026-12-01 · Critical condition recorded: oracle failure, issuer insolvency", r);
  r = await one(list([row({ critical_condition: { state: "review_overdue", codes: ["oracle_failure"] } })]));
  check("one whose review is overdue says so", r.line.endsWith("· Critical condition recorded: oracle failure (review overdue)"), r);
  r = await one(list([row({ model_withdrawn: true })]));
  check("a rating of a withdrawn model version is not in force: no figure, no band", r.line === "Model version withdrawn, not in force", r);
  r = await one(list([]));
  check("no row in a complete list: no rating published", r.line === "No rating published", r);
  r = await one(list([], "/api/v1/ratings?cursor=x"));
  check("no row in a list that goes on: not known, never \"no rating\"", r.line === "The rating could not be read", r);
  r = await one(down);
  check("ratings down: the asset is still found, and its rating is \"could not be read\"", r.state === "found" && r.n === 1 && r.line === "The rating could not be read", r);
  r = await one([200, envl({ rows: [] }, "populated")]);
  check("an answer that is no list: not known either", r.state === "found" && r.line === "The rating could not be read", r);
  check("one read of the ratings for each search", asked.length === 10 && asked.every((u) => /[?&]limit=500/.test(u) && !/as_of/.test(u)), asked);
  await one(list([row()]), { asOf: "2026-11-24" });
  check("on a dated page the rating is the one at that date", /as_of=2026-11-24T23(:|%3A)59(:|%3A)59\.999Z/.test(asked.at(-1)), asked.at(-1));
  for (const [band, label] of Object.entries(globalThis.DefiAssetBands.LABELS)) {
    r = await one(list([row({ band })]));
    check(`the band ${band} has the asset page's name`, r.line === `29/100 risk severity · ${label} · as of 2026-12-01`, r);
  }
  const real = await S.lookup(live, RED.S);
  check("the real route answers: this asset was never rated", real.items.length === 1 && line(real.items[0]) === "No rating published", real.items);
  const e = await S.lookup(live, ENT), w = await S.lookup(live, ADDR), gone = await S.lookup(live, RED.A);
  check("an issuer, a wallet and a retired asset carry no rating line", !line(e.items[0]) && !!line(e.items[1]) && !line(w.items[0]) && !line(gone.items[0]), [e.items, w.items, gone.items]);
}

/* ---------- demo directory ---------- */
{
  const text = fs.readFileSync(path.join(root, "assets/js/subject-search-demo-data.js"), "utf8");
  check("the demo directory matches the research fixtures (node scripts/search-directory-fixture.mjs)", text === build());
  const dir = globalThis.DefiSearchDirectory, demo = DefiApi.create({ mode: "fixture", fixtures: Demo.fixtures(async () => dir) }), o = {};
  const kel = await S.lookup(demo, "kel", o);
  check("demo: KEL has two live holders, both listed", kel.demo && /^2 assets use the ticker KEL/.test(kel.message) && kel.items.slice(0, 2).every((i) => i.ticker === "KEL" && !i.retired), kel);
  const old = dir.subjects.find((s) => s.tombstone);
  const t = await S.lookup(demo, old.id, o);
  check("demo: the retired asset names its successor", t.items[0].retired.successor === old.tombstone.successor && !!old.tombstone.successor, t);
  const one = await S.lookup(demo, "Aurelia", o);
  check("demo: one match is still only listed", one.state === "found" && one.message === "1 match.", one);
  const issuer = await S.lookup(demo, dir.issuers[0].id, o);
  check("demo: issuer and its asset", issuer.items.map((i) => i.type).join() === "entity,asset", issuer);
  const byName = await S.lookup(demo, dir.issuers[0].name, o);
  check("demo: issuer by name", ids(byName)[0] === dir.issuers[0].id && byName.items[1].type === "asset", byName);
  const live2 = dir.subjects.find((s) => s.contracts.length), key = live2.contracts[0];
  check("demo: contract lookup", ids(await S.lookup(demo, key, o))[0] === live2.id && ids(await S.lookup(demo, key.split(":").pop(), o))[0] === live2.id);
  check("demo: an unresolvable identifier is none", (await S.lookup(demo, AST, o)).state === "none");
  const at = async (text, asOf) => line((await S.lookup(demo, text, { ...o, asOf })).items[0]);
  check("demo: the rating beside an asset is the snapshot's, and an earlier page shows the earlier one", (await at("Aurelia")) === "18/100 risk severity · Low risk · as of 2026-12-01" &&
    (await at("Aurelia", "2026-11-24")) === "21/100 risk severity · Moderate risk · as of 2026-11-24" && (await at("Aurelia", "2026-11-30")).endsWith("2026-11-24") && (await at("Aurelia", "2026-11-01")) === "No rating published");
  check("demo: a withheld asset is not scored", (await at("Fluxion")) === "Not scored · as of 2026-12-01", await at("Fluxion"));
  const many = await S.lookup(demo, "a", o);
  check("a long list says it is cut", /^Showing \d+ of \d+ matches/.test(many.message), many.message);
  const broken = DefiApi.create({ mode: "fixture", fixtures: Demo.fixtures(async () => { throw new Error("HTTP 503"); }) });
  check("demo directory missing is unavailable", (await S.lookup(broken, "KEL", o)).state === "unavailable");
}

/* ---------- breadcrumb trail ---------- */
{
  const h = Trail.indexHref;
  check("no saved view, no date: the plain index", h("", null) === "/research/");
  check("filters come back", h("band=low&sort=-name&page=2", null) === "/research/?band=low&sort=-name&page=2");
  check("the page's date wins, and drops a page number from another snapshot", h("band=low&as_of=2026-12-01&page=2", "2026-11-24") === "/research/?band=low&as_of=2026-11-24");
  check("the same date keeps the page number", h("as_of=2026-12-01&page=2", "2026-12-01") === "/research/?as_of=2026-12-01&page=2");
  check("a malformed date is ignored", h("band=low", "javascript:1") === "/research/?band=low");
  check("an alert set from a portfolio goes back to that portfolio", Rule.parentCrumb("portfolio", "prt_x1").href === "/research/portfolio/?id=prt_x1");
  check("…from an asset, to that asset; otherwise the default parent stays", Rule.parentCrumb("asset", AST).href.endsWith(AST) && Rule.parentCrumb("asset", "//evil") === null && Rule.parentCrumb("", "") === null);
}
suiteResult(passed, failed);
