/* One result across REST, MCP, the app's loan arithmetic and an offline file, in workerd (#807, #872).
 *
 * test/risk-surface-parity.mjs rehearses the rules on a model of the three
 * surfaces. This suite runs the real code: routeV2, createMcpServer, developer
 * keys and grants, bundled into a fixture Worker (test/fixtures/distribution/
 * rehearsal-worker.mjs) on workerd, then stopped and started cold on separate
 * local bindings that hold only the backup and the revocation journal.
 *
 * Expected values are written here by hand, not read from any surface.
 * Offline, synthetic, no deployment. Recovery time is this machine's, not a target.
 *   node test/workerd-distribution.mjs [--write]   (--write saves docs/rehearsals/2026-12-23-workerd-distribution.json)
 */
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import * as H from "../scripts/workerd-harness.mjs";
import { portfolioLoans } from "../worker/lib/loan-health.js";
import { cardState, renderCard } from "../worker/lib/rating-card.js";
import { buildPacket } from "../worker/lib/offline-packet.js";
import { goNoGo } from "../worker/lib/risk/surface-parity.js";
import { cmp } from "../worker/lib/decimal.js";
import { readPacket } from "../scripts/offline-reader.mjs";
import { buildStore, T0 } from "./fixtures/distribution/store.mjs";

const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const MIN = 60_000;
const { S, EX104, store } = buildStore();
const ev = store.evidence.get(EX104);

const bundle = (await build({ entryPoints: [path.join(H.ROOT, "test/fixtures/distribution/rehearsal-worker.mjs")], bundle: true, format: "esm", write: false, logLevel: "error" })).outputFiles[0].text;
let outbound = 0;
async function boot() {
  const mf = new Miniflare(convertV4MiniflareOptions({ ...H.OFFLINE_RUNTIME_OPTIONS, name: "distribution", modules: true, script: bundle,
    compatibilityDate: H.readProdConfig().compatibility_date, kvNamespaces: ["PUBLICATION", "BACKUP", "JOURNAL"],
    outboundService: () => { outbound++; return new Response("outbound disabled", { status: 503 }); } }));
  await mf.ready;
  const kv = Object.fromEntries(await Promise.all(["PUBLICATION", "BACKUP", "JOURNAL"].map(async (n) => [n, await mf.getKVNamespace(n)])));
  const send = async (p, { token, body } = {}) => {
    const r = await mf.dispatchFetch(`https://fixture.invalid${p}`, { method: body ? "POST" : "GET",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: body && JSON.stringify(body) });
    return { status: r.status, retry: r.headers.get("retry-after"), cache: r.headers.get("cache-control"), body: await r.json() };
  };
  return { mf, kv, send, publish: (p) => kv.PUBLICATION.put("latest", JSON.stringify(p)) };
}

// ---------------------------------------------------------------- the channels, each read its own way

const probes = [];
const mcp = async (rt, token, name, args) => {
  const r = await rt.send("/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
  return { ...r, data: r.body.result?.structuredContent ?? null };
};
/** The decision on both online channels: REST status and body, MCP body. */
async function online(rt, { key, grant }, { shock_pct = "-15", as_of } = {}) {
  const when = as_of ? { as_of } : {};
  const rest = {
    rating: await rt.send(`/v2/ratings/position/${S.position}${as_of ? `?as_of=${as_of}` : ""}`, { token: key }),
    stress: await rt.send("/v2/stress", { token: key, body: { position: S.position, shock_pct, ...when } }),
  };
  const host = {
    rating: await mcp(rt, grant, "get_rating", { kind: "position", subject: S.position, ...when }),
    stress: await mcp(rt, grant, "stress_position", { position: S.position, shock_pct, ...when }),
  };
  for (const r of [rest.rating, rest.stress]) probes.push({ answered: r.status === 200 || r.body.error?.code === "stale", fresh: r.status === 200 && !as_of });
  return { rest, host };
}
const facts = (rating, stress) => ({
  revision: stress.revision, rating_revision: rating.revision?.id, evidence: stress.evidence?.id, evidence_digest: stress.evidence?.digest,
  baseline: stress.baseline?.value, stressed: stress.health_factor?.value, unit: stress.health_factor?.scale,
  collateral_usd: stress.inputs?.collateral_usd, debt_usd: stress.inputs?.debt_usd, exclusions: stress.excluded?.length,
  reasons: [stress.baseline?.value_reason, stress.health_factor?.value_reason].join(),
});
let discrepancies = 0;
function compare(label, expected, surfaces) {
  const wrong = [];
  for (const [surface, got] of Object.entries(surfaces)) for (const [k, want] of Object.entries(expected)) {
    if (!(k in got)) continue;                                   // a field this channel does not carry
    const numeric = ["baseline", "stressed", "collateral_usd", "debt_usd"].includes(k) && want !== null && typeof got[k] === "string";
    if (numeric ? cmp(got[k], want) !== 0 : got[k] !== want) wrong.push({ surface, field: k, want, got: got[k] });
  }
  discrepancies += wrong.length;
  check(label, !wrong.length, wrong);
}

const positions = [
  { claim_id: "c1", account_id: "W1", protocol: "lend_fixture", scope: "account", side: "collateral", asset_id: "ETHX", value_usd: ev.position.collateral_usd, threshold: ev.position.liquidation_threshold },
  { claim_id: "d1", account_id: "W1", protocol: "lend_fixture", scope: "account", side: "debt", asset_id: "USDX", value_usd: ev.position.debt_usd },
];
const app = (shock) => portfolioLoans(positions, shock ? { shock: { ETHX: shock } } : undefined).scopes[0].health_factor;
const rev = { revision: "rev-p01-2", cutoff: new Date(T0).toISOString(), method: { id: "hf-demo", version: "1" }, holdings: [
  { id: "P-01", alias: "W1", asset: "ETHX", value_usd: "12500.00", supported: true },
  { id: "P-02", alias: "W2", asset: "SYNX", value_usd: null, supported: false, reason: "price unavailable" },
  { id: "P-03", alias: "W3", asset: "SYNY", value_usd: null, supported: false, reason: "chain not supported" }],
  subtotal_usd: "12500.00", unsupported: ["P-02", "P-03"], loans: portfolioLoans(positions), flow: { pnl_usd: "0.00" },
  provenance: [{ id: EX104, class: "chain", digest: ev.digest }] };
const exportFile = (now, checked = now) => JSON.stringify(buildPacket({ book: { alias: "North" }, rev, positions, valuation: { start: "12500", close: "12500", contributions: [], withdrawals: [] },
  latest_revision: rev.revision, latest_checked_at: checked, now }, { export: "allowed" }).packet);
const file = exportFile(T0);
const offline = (now) => {
  const r = readPacket(file, { now }), p = JSON.parse(file);
  return { r, facts: { revision: r.revision, evidence: p.evidence_index[0].id, evidence_digest: p.evidence_index[0].digest, baseline: r.recomputed.loans[0].health_factor,
    unit: p.units.health_factor.split(",")[0], collateral_usd: p.loan_inputs[0].value_usd, debt_usd: p.loan_inputs[1].value_usd, exclusions: r.recomputed.unsupported.length } };
};

const V2 = { revision: "rev-p01-2", rating_revision: "rev-p01-2", evidence: EX104, evidence_digest: ev.digest, baseline: "1.25", stressed: "1.0625", unit: "ratio",
  collateral_usd: "12500", debt_usd: "8000", exclusions: 2, reasons: "," };
const V3 = { ...V2, revision: "rev-p01-3", rating_revision: "rev-p01-3", evidence: "ev_0000000000000105", baseline: "1.3", stressed: "1.105", collateral_usd: "13000" };
delete V3.evidence_digest;                                       // compared channel to channel below
const noNumbers = (x) => !/12500|13000|8000|1\.25|1\.0625|1\.105/.test(JSON.stringify(x));

let rt = await boot();
let clock = T0;
await rt.publish({ now: clock, checked_at: clock });
const chatgpt = (await rt.send("/_fixture/connect", { body: { id: "host_chatgpt", name: "ChatGPT" } })).body;
const claude = (await rt.send("/_fixture/connect", { body: { id: "host_claude", name: "Claude" } })).body;
const key = (await rt.send("/_fixture/key", { body: {} })).body;
const lostKey = (await rt.send("/_fixture/key", { body: {} })).body;

/* ---------- 1. one version everywhere ---------- */
{
  const a = await online(rt, { key: key.token, grant: chatgpt.token });
  compare("baseline and −15%: REST, MCP, the app's loan arithmetic and the offline file give the same revision, inputs, unit, evidence digest and values", V2, {
    rest: facts(a.rest.rating.body, a.rest.stress.body), mcp: facts(a.host.rating.data, a.host.stress.data),
    app: { baseline: app(), stressed: app("-0.15") }, offline_file: offline(clock).facts });
  check("REST and MCP bodies are identical, digest included", JSON.stringify(a.rest.stress.body) === JSON.stringify(a.host.stress.data) && a.rest.rating.body.digest === a.host.rating.data.digest, null);
  check("no response may be cached", [a.rest.rating, a.rest.stress, a.host.rating, a.host.stress].every((r) => r.cache === "no-store"), null);
  const status = await mcp(rt, chatgpt.token, "get_report_status", { report_id: "rpt_fixture_north_1" });
  check("the report tool returns id, status and version only", Object.keys(status.data).join() === "report_id,status,version", status.data);
}

/* ---------- 2. one withholding decision ---------- */
{
  await rt.publish({ now: clock, checked_at: clock, withheld: ["inputs.debt_usd"] });
  const a = await online(rt, { key: key.token, grant: chatgpt.token });
  compare("a licensed input is withheld on REST and MCP, with the values computed from it", { ...V2, evidence_digest: null, baseline: null, stressed: null, debt_usd: null, reasons: "licence,licence" },
    { rest: facts(a.rest.rating.body, a.rest.stress.body), mcp: facts(a.host.rating.data, a.host.stress.data) });
  check("neither channel leaks the withheld debt", !/8000/.test(JSON.stringify([a.rest, a.host])), null);
}

/* ---------- 3. the source stalls ---------- */
{
  await rt.publish({ now: clock + 16 * MIN, checked_at: clock });
  const a = await online(rt, { key: key.token, grant: chatgpt.token });
  check("source stall: REST answers 503 stale with Retry-After and no value", a.rest.stress.status === 503 && a.rest.stress.body.error.code === "stale" && a.rest.stress.retry && noNumbers(a.rest), a.rest.stress);
  check("source stall: MCP answers stale and no value", a.host.stress.data.error.code === "stale" && noNumbers(a.host), a.host.stress.data);
  const o = offline(clock + 16 * MIN).r;
  check("the file still opens, labelled historical, and does not claim to be current", o.freshness === "historical" && /not known offline/.test(o.notice), o);
}

/* ---------- 3b. the oracle stops while a report is being exported (#742) ---------- */
{
  const card = (body, now) => renderCard(body, { now, rights: { display: true }, label: "P-01" });
  const pick = async () => {
    const r = await online(rt, { key: key.token, grant: chatgpt.token });
    return { rating: r.rest.rating, stress: r.rest.stress, host: r.host };
  };
  await rt.publish({ now: clock, checked_at: clock });
  const before = await pick();                                  // the page loads its card; the export starts
  const down = clock + 16 * MIN;
  await rt.publish({ now: down, checked_at: clock });           // the last good check is 16 minutes old
  const during = await pick();
  const finished = exportFile(down, clock);                     // the export ends during the outage
  const loaded = card(before.rating.body, down), reloaded = card(during.rating.body, down);
  check("control: before the outage the card is live and an export says it was current", card(before.rating.body, clock).state === "live"
    && JSON.parse(exportFile(clock)).correction_at_export.status === "current_at_export", cardState(before.rating.body, { now: clock, rights: { display: true } }));
  const says = { api: during.rating.body.error?.code, stress: during.stress.body.error?.code, assistant: during.host.rating.data.error?.code,
    loaded_badge: loaded.reason, reloaded_badge: reloaded.reason, report: JSON.parse(finished).correction_at_export.status };
  check("outage during an export: API, assistant, badge and report all say the value is not confirmed", JSON.stringify(says) === JSON.stringify({ api: "stale", stress: "stale", assistant: "stale",
    loaded_badge: "source_stalled", reloaded_badge: "source_stalled", report: "unconfirmed_at_export" }), says);
  check("…and neither badge keeps the old number, on screen or for a screen reader", [loaded, reloaded].every((c) => noNumbers([c.html.replace(/<style>.*?<\/style>/s, ""), c.sr_text])), null);
  const opened = readPacket(finished, { now: down });
  check("…the exported file still opens with its dated figures", opened.matches_published && opened.correction_at_export === "unconfirmed_at_export" && opened.as_of === new Date(T0).toISOString(), opened);
  await rt.publish({ now: down, checked_at: down });
  const back = await pick();
  check("when the source returns, the reloaded badge, the API and a new export agree again", back.rating.status === 200 && card(back.rating.body, down).state === "live"
    && back.rating.body.revision.id === rev.revision && JSON.parse(exportFile(down)).correction_at_export.status === "current_at_export", back.rating.body);
  await rt.publish({ now: clock, checked_at: clock });
}

/* ---------- 4. backup, then a correction, then a withdrawal ---------- */
clock += 20 * MIN;
await rt.publish({ now: clock, checked_at: clock });
const backupAt = (await rt.send("/_fixture/backup", { body: {} })).body.at;
clock += 5 * MIN;
const replaced_at = clock;
await rt.publish({ now: clock, checked_at: clock, replaced_at });
const corrected = await online(rt, { key: key.token, grant: chatgpt.token });
compare("after the branch is replaced REST and MCP serve the corrected revision", V3, { rest: facts(corrected.rest.rating.body, corrected.rest.stress.body), mcp: facts(corrected.host.rating.data, corrected.host.stress.data) });
check("both carry the same new evidence digest, not the old one", corrected.rest.stress.body.evidence.digest === corrected.host.stress.data.evidence.digest && corrected.rest.stress.body.evidence.digest !== ev.digest, null);
{
  const before = new Date(replaced_at - MIN).toISOString();
  const h = await online(rt, { key: key.token, grant: chatgpt.token }, { as_of: before });
  compare("a read dated before the replacement still gives the old answer", V2, { rest: facts(h.rest.rating.body, h.rest.stress.body), mcp: facts(h.host.rating.data, h.host.stress.data) });
  check("…and names its successor and the date", [h.rest.rating.body, h.host.rating.data].every((b) => b.revision.superseded_by === "rev-p01-3" && b.revision.superseded_at === new Date(replaced_at).toISOString()), h.rest.rating.body.revision);
}
await rt.send("/_fixture/revoke", { body: { grant: claude.id, key: lostKey.id } });
const gone = async (r) => ({ mcp: await mcp(r, claude.token, "get_rating", { kind: "position", subject: S.position }), rest: await r.send(`/v2/ratings/position/${S.position}`, { token: lostKey.token }) });
const denied = ({ mcp: m, rest }) => m.status === 401 && m.body.error === "revoked" && rest.status === 401 && noNumbers([m.body, rest.body]);
const revokedNow = await gone(rt);
check("the withdrawn Claude grant and the revoked key are refused on the next request; ChatGPT and the other key are not", denied(revokedNow)
  && (await online(rt, { key: key.token, grant: chatgpt.token })).host.rating.status === 200, revokedNow);

/* ---------- 5. cold restoration into isolated bindings ---------- */
const saved = { backup: await rt.kv.BACKUP.get("latest"), journal: await rt.kv.JOURNAL.get("latest") };
const lateGrant = (await rt.send("/_fixture/connect", { body: { id: "host_late", name: "Late host" } })).body;
const publication = { now: clock, checked_at: clock, replaced_at };
const outageStart = performance.now();
await rt.mf.dispose();
rt = await boot();
await rt.publish(publication);
await rt.kv.BACKUP.put("latest", saved.backup);
const noJournal = await online(rt, { key: key.token, grant: chatgpt.token });
check("restored without the revocation journal: every channel refuses", noJournal.rest.stress.status === 503 && noJournal.rest.stress.body.error.code === "revocations_unavailable" && noJournal.host.stress.status === 503 && noNumbers(noJournal), noJournal.rest.stress);
await rt.kv.JOURNAL.put("latest", saved.journal);
const back = await online(rt, { key: key.token, grant: chatgpt.token });
const recoveryMs = Math.round(performance.now() - outageStart);
compare("after a cold restore REST and MCP serve the corrected revision, not the one in force at backup", V3, { rest: facts(back.rest.rating.body, back.rest.stress.body), mcp: facts(back.host.rating.data, back.host.stress.data) });
check("…with the same digests as before the outage", back.rest.stress.body.digest === corrected.rest.stress.body.digest && back.host.stress.data.digest === corrected.host.stress.data.digest, null);
const stillGone = await gone(rt);
check("the backup held both as active, and both stay denied after the restore", JSON.parse(saved.backup).grants.grants.find((g) => g.grant_id === claude.id).revoked_at === null && denied(stillGone), stillGone);
check("a grant made after the backup is lost and refused, not guessed", (await mcp(rt, lateGrant.token, "get_rating", { kind: "position", subject: S.position })).body.error === "invalid_token", null);
check("nothing tried to leave the runtime", outbound === 0, outbound);
await rt.mf.dispose();

/* ---------- 6. separate numbers, no composite ---------- */
const decision = goNoGo({ discrepancy_count: discrepancies });
const share = (k) => `${probes.filter((p) => p[k]).length}/${probes.length}`;
const measured = { rest_requests_answered: share("answered"), rest_requests_with_a_fresh_result: share("fresh"), local_recovery_ms: recoveryMs,
  data_loss_window_s: (clock - backupAt) / 1000, discrepancy_count: discrepancies, decision: decision.decision, reviewer: null };
check("no mismatch, and still no go without a reviewer", discrepancies === 0 && decision.decision === "pending_signoff", decision);
console.log("measured " + JSON.stringify(measured));
const failed = results.filter((r) => !r.ok).length;
if (process.argv.includes("--write") && !failed) {
  fs.writeFileSync(path.join(H.ROOT, "docs/rehearsals/2026-12-23-workerd-distribution.json"), JSON.stringify({ rehearsal: "#807", synthetic: true, runtime: "workerd (local Miniflare)",
    expected: { before: V2, after_replacement: V3 }, checks: results, measured, unrun: ["production Cloudflare bindings", "real ChatGPT, Claude or desktop hosts", "Pro PDF renderer", "reviewer sign-off"] }, null, 2) + "\n");
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
