// Stored reports (#234, migration 0072) through the /api/v1 dispatcher: make, list, download, rebuild, public check,
// delete, expire, account export and deletion. The report comes from the real research-export producer on the committed
// synthetic fixture, presented here as the published store a server would read. No network.
//   node --no-warnings test/report-records-route.mjs
import "./lib/net-guard.mjs";
import fs from "node:fs";
import vm from "node:vm";
import { D1 } from "./d1.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { purgeReportRecords } from "../worker/handlers/report-records.js";
import { D1ReportRecords, MAX_REPORTS } from "../worker/lib/report-records-d1.js";
import { createSession, signSessionToken } from "../worker/lib/auth.js";
import { contentHash } from "../worker/lib/report-record.js";
import { formatParity, parseRendered } from "../worker/lib/report-render.js";
import { eraseAccount, eraseAccountRiskData } from "../worker/lib/account-delete.js";
import { SECTIONS } from "../worker/lib/account-export.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 600)}`); };
const root = new URL("..", import.meta.url);
const readJson = (p) => JSON.parse(fs.readFileSync(new URL(p, root), "utf8"));
const clone = (v) => JSON.parse(JSON.stringify(v));

const ctx = { window: {} };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL("assets/js/research-export.js", root), "utf8"), ctx);
const AUR = readJson("assets/fixtures/research/assets/ast_xbc6mpn38wyyrvmpfhx3q9hfzr.json");
const REGISTER = readJson("assets/fixtures/research/licences.json");
const SUBJECT = { type: "asset", id: AUR.asset.asset_id };
const LATEST = AUR.snapshots["2026-12-01"], OLDER = AUR.snapshots["2026-11-24"];

// The published store. `gone` drops a snapshot; `patch` alters what is read back; `later` is what replaced it.
const world = { gone: new Set(), patch: null, changes: [], demo: false, withheld: false, permitted: true, status: true };
const reportSources = {
  async open({ type, subject, as_of, inputs }) {
    if (type !== "asset" || subject.id !== SUBJECT.id) return null;
    const pick = as_of ? AUR.snapshots[as_of] : LATEST;
    if (!inputs && !pick) return null;
    return {
      permitted: world.permitted, exportBuilder: ctx.window.DefiResearchExport,
      inputs: inputs ?? { snapshot_ids: [pick.snapshot_id], model_versions: [pick.model_version], registry_version: REGISTER.register_version },
      loadSnapshot(id) {
        const s = Object.values(AUR.snapshots).find((x) => x.snapshot_id === id);
        if (!s || world.gone.has(id)) return null;
        const snapshot = clone(s);
        if (world.withheld) Object.assign(snapshot.rating, { status: "withheld", value: null, band: null, withheld_reason: "insufficient_evidence" });
        if (world.patch) world.patch(snapshot);
        return { asset: AUR.asset, snapshot, superseded_by: null, demo: world.demo };
      },
      loadRegister: (v) => (v === REGISTER.register_version ? clone(REGISTER) : null),
    };
  },
  async status(ids) { return world.status ? { retained: ids.filter((i) => !world.gone.has(i)), changes: world.changes } : null; },
};

const db = new D1("./migrations");
const T = Date.parse("2026-12-10T09:00:00Z"), DAY = 864e5;
const seen = [];
const spy = new Proxy(db, { get(t, p) { if (p === "prepare") return (sql) => { seen.push(sql); return t.prepare(sql); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } });
const env = { HEALTH_DB: spy, SESSION_HMAC_KEY: "k", REPORT_RECORDS_ENABLED: "true", REPORT_RETENTION_DAYS: "30" };
const cookies = {};
for (const uid of ["u-a", "u-b"]) {
  db.db.prepare("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)").run(uid, T, T);
  const s = await createSession(env, { userId: uid, walletAddress: null, request: new Request("https://x.test/") });
  cookies[uid] = "ds_session=" + signSessionToken(s.id, "k");
}
async function call(uid, method, path, body, { e = env, now = T, sources = reportSources } = {}) {
  const res = await handleV1(new Request("https://x.test/api/v1/reports" + path, { method, headers: uid ? { cookie: cookies[uid] } : {}, body: body === undefined ? undefined : JSON.stringify(body) }), e, { now: () => now, reportSources: sources });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: res.status, body: json, text, headers: res.headers };
}
let k = 0;
const ask = (over = {}) => ({ request_key: `key-${String(++k).padStart(5, "0")}`, type: "asset", subject: SUBJECT, ...over });
const row = (id) => db.db.prepare("SELECT * FROM report_records WHERE id = ?").get(id);
const refused = (sql, ...a) => { try { db.db.prepare(sql).run(...a); return null; } catch (e) { return e.message; } };

// ── off and unconfigured ────────────────────────────────────────────────────
{
  seen.length = 0;
  const off = await call("u-a", "POST", "", ask(), { e: { ...env, REPORT_RECORDS_ENABLED: undefined } });
  const purge = await purgeReportRecords({ ...env, REPORT_RECORDS_ENABLED: undefined }, T);
  check("switched off: the dispatcher's 404, and no report table is read", off.status === 404 && purge.skipped && !seen.some((s) => /report_record/.test(s)), off.body);
  const noDays = [];
  for (const v of [undefined, "", "0", "-5", "forever", "1.5"]) noDays.push((await call("u-a", "POST", "", ask(), { e: { ...env, REPORT_RETENTION_DAYS: v } })).body.error);
  check("no report is saved until the owner sets how long to keep it", noDays.every((e) => e === "retention_not_set"), noDays);
  check("with no source wired, making a report is refused", (await call("u-a", "POST", "", ask({ type: "portfolio_exposure" }), { sources: null })).body.error === "source_unavailable");
  check("every route but the public check needs a session", (await Promise.all([["GET", ""], ["POST", "", {}], ["GET", "/rpt_x"], ["DELETE", "/rpt_x"], ["GET", "/rpt_x/download"], ["POST", "/rpt_x/verify", {}]].map(([m, p, b]) => call(null, m, p, b)))).every((r) => r.status === 401));
}

// ── making a report ─────────────────────────────────────────────────────────
const first = ask();
const A = await call("u-a", "POST", "", first);
const ID = A.body.id;
check("one report is made with its inputs, hash and end date", A.status === 201 && /^rpt_/.test(ID) && A.body.inputs.snapshot_ids[0] === LATEST.snapshot_id && A.body.expires_at === new Date(T + 30 * DAY).toISOString() && row(ID).content_hash === A.body.content_hash, A.body);
const again = await call("u-a", "POST", "", first, { now: T + 5000 });
check("a retry returns the same report; the key cannot be reused for another", again.status === 200 && again.body.id === ID && again.body.created_at === A.body.created_at && (await call("u-a", "POST", "", { ...first, as_of: "2026-11-24" })).body.error === "request_key_reused", again.body);
const twin = ask(), twins = await Promise.all([1, 2, 3].map(() => call("u-a", "POST", "", twin)));
check("three identical requests at once make one report", new Set(twins.map((r) => r.body.id)).size === 1 && twins.filter((r) => r.status === 201).length === 1, twins.map((r) => r.body));
check("figures sent by the page are refused", (await call("u-a", "POST", "", ask({ snapshot: { value: 1 } }))).body.error === "unknown_field" && (await call("u-a", "POST", "", ask({ inputs: {} }))).body.error === "unknown_field");
const bad = [];
for (const o of [{ request_key: "x" }, { type: "poem" }, { type: "incident" }, { subject: null }, { subject: { type: "asset", id: "../x" } }, { as_of: "soon" }, { subject: { type: "asset", id: "ast_other" } }]) { const r = await call("u-a", "POST", "", ask(o)); bad.push(`${r.status} ${r.body.error}`); }
check("bad or unknown requests are refused by name", JSON.stringify(bad) === JSON.stringify(["400 invalid_request", "400 unknown_report_type", "422 unsupported_type", "400 invalid_request", "400 invalid_request", "400 invalid_request", "404 not_found"]), bad);
world.permitted = false;
check("a source that did not check the reader's permission is refused", (await call("u-a", "POST", "", ask())).status === 404);
world.permitted = true; world.demo = true;
check("demo data is never stored", (await call("u-a", "POST", "", ask())).body.error === "demo_not_recorded");
world.demo = false; world.withheld = true;
const wh = await call("u-a", "POST", "", ask()), whOk = await call("u-a", "POST", "", ask({ accept_withheld: true }));
const whJson = await call("u-a", "GET", `/${whOk.body.id}/download?format=json`);
check("a withheld subject needs a clear yes, and the report then says why it is withheld", wh.status === 422 && wh.body.reason_codes[0] === "insufficient_evidence" && whOk.status === 201 && whJson.text.includes("insufficient_evidence"), [wh.body, whOk.body]);
world.withheld = false;

// ── reading ─────────────────────────────────────────────────────────────────
const files = Object.fromEntries(await Promise.all(["json", "csv", "html", "pdf"].map(async (f) => [f, await call("u-a", "GET", `/${ID}/download?format=${f}`)])));
const parsed = Object.entries(files).map(([f, r]) => parseRendered(f, r.text));
check("all four formats download and carry the same fields, id and hash", Object.values(files).every((r) => r.status === 200 && r.headers.get("cache-control").includes("no-store") && r.headers.get("content-disposition").startsWith("attachment"))
  && parsed.every((p) => p.report.report_id === ID && p.report.content_hash === A.body.content_hash && JSON.stringify(p.fields) === JSON.stringify(parsed[0].fields)) && parsed[0].fields.length > 50, parsed.map((p) => p.report?.report_id));
check("the stored row itself renders the same in every format", formatParity(await new D1ReportRecords(db).get(ID)).agree);
check("an unknown format is refused", (await call("u-a", "GET", `/${ID}/download?format=doc`)).status === 400);
const meta = await call("u-a", "GET", `/${ID}`);
check("the detail answer has the status but no figures and no account id", meta.body.status === "current" && !("snapshot" in meta.body) && !meta.text.includes("u-a"), meta.body);
const cross = await Promise.all([call("u-b", "GET", `/${ID}`), call("u-b", "GET", `/${ID}/download?format=json`), call("u-b", "POST", `/${ID}/verify`, {}), call("u-b", "DELETE", `/${ID}`), call("u-b", "GET", "/rpt_00000000000000000000000000")]);
check("another member gets the same 404 as for a report that does not exist", cross.every((r) => r.status === 404 && r.text === cross[4].text), cross.map((r) => r.status));
await call("u-a", "POST", "", ask({ as_of: "2026-11-24" }), { now: T + 60_000 });
const list = await call("u-a", "GET", "?limit=2"), next = await call("u-a", "GET", `?limit=2&cursor=${list.body.next_cursor}`);
check("the list is newest first, pages without gaps and is the caller's own", list.body.matched === 4 && new Set([...list.body.reports, ...next.body.reports].map((r) => r.id)).size === 4 && list.body.reports[0].created_at > list.body.reports[1].created_at && (await call("u-b", "GET", "")).body.reports.length === 0, list.body);

// ── corrected, unknown and lost inputs ──────────────────────────────────────
world.changes = [{ snapshot_id: LATEST.snapshot_id, kind: "corrected", at: "2026-12-11T00:00:00Z", changelog_url: "/changelog/#x" }];
const fixed = await call("u-a", "GET", `/${ID}/download?format=html`);
check("a corrected rating shows a notice in the list and in a fresh file; the figures do not change", (await call("u-a", "GET", "?status=corrected")).body.matched === 3 && /corrected/i.test(fixed.text)
  && JSON.stringify(parseRendered("html", fixed.text).fields) === JSON.stringify(parsed[0].fields), fixed.status);
world.changes = []; world.status = false;
const unk = await call("u-a", "GET", "");
check("a status nobody could check is unavailable, never current", unk.body.reports.every((r) => r.status === "unavailable") && (await call("u-a", "GET", "?status=current")).status === 503 && (await call("u-a", "GET", `/${ID}/download?format=json`)).text.includes('"unavailable"'), unk.body.reports[0]);
world.status = true; world.gone.add(OLDER.snapshot_id);
const lost = (await call("u-a", "GET", "?status=inputs_not_retained")).body.reports[0];
check("when an input is gone the stored copy still downloads, but cannot be rebuilt", lost.can_regenerate === false && (await call("u-a", "GET", `/${lost.id}/download?format=csv`)).status === 200 && (await call("u-a", "POST", `/${lost.id}/verify`, {})).body.error === "inputs_not_retained", lost);
world.gone.clear();

// ── rebuild and compare ─────────────────────────────────────────────────────
const v1 = await call("u-a", "POST", `/${ID}/verify`, {}), v2 = await call("u-a", "POST", `/${ID}/verify`, {});
check("rebuilding twice gives the stored hash both times, in every format", [v1, v2].every((v) => v.body.matches && v.body.regenerated_hash === A.body.content_hash && Object.values(v.body.formats).every((f) => f.matches)), v1.body);
const copy = await call("u-a", "POST", `/${ID}/verify`, { format: "csv", artifact: files.csv.text });
const altered = await call("u-a", "POST", `/${ID}/verify`, { format: "csv", artifact: files.csv.text.replace(/observed/, "imagined") });
check("a downloaded copy checks out; one changed word is found and listed", copy.body.matches === true && altered.body.matches === false && altered.body.formats.csv.differences.length > 0, altered.body);
world.patch = (s) => { s.model_note = "x"; s.as_of = "2026-01-01"; };
const drift = await call("u-a", "POST", `/${ID}/verify`, {});
check("an input that reads back differently does not match, and the field is named", drift.body.matches === false && drift.body.differences.length > 0 && drift.body.stored_intact === true, drift.body);
world.patch = null;

// ── the public check ────────────────────────────────────────────────────────
const pub = (id, hash, o) => call(null, "GET", `/verify?id=${id}&hash=${hash}`, undefined, o);
const H = A.body.content_hash, other = "sha256:" + "0".repeat(64);
const yes = await pub(ID, H), wrongHash = await pub(ID, other), wrongId = await pub("rpt_00000000000000000000000000", H);
check("the public check says only whether the pair is known, and when it was made", JSON.stringify(yes.body) === JSON.stringify({ known: true, created_at: A.body.created_at }) && wrongHash.text === wrongId.text && wrongHash.body.known === false, [yes.body, wrongHash.body, wrongId.body]);
seen.length = 0;
check("a malformed pair is refused before any read", (await pub(ID, "x")).status === 400 && (await call(null, "GET", `/verify?id=${ID}`)).status === 400 && seen.length === 0, seen);
const limited = await handleV1(new Request(`https://x.test/api/v1/reports/verify?id=${ID}&hash=${H}`), env, { now: () => T, readRateLimit: async () => new Response("", { status: 429, headers: { "retry-after": "60" } }) });
check("the public check is under the same read limit as the other public routes", limited.status === 429);

// ── what the database refuses ───────────────────────────────────────────────
const tries = [refused("UPDATE report_records SET snapshot_json = '{}' WHERE id = ?", ID), refused("UPDATE report_records SET expires_at = '2099' WHERE id = ?", ID),
  refused("INSERT OR REPLACE INTO report_records SELECT * FROM report_records WHERE id = ?", ID), refused("UPDATE report_record_events SET detail_json = '{}' WHERE report_id = ?", ID),
  refused("UPDATE report_records SET created_at = '2020', deleted_at = '2026', subject_id = NULL, inputs_json = NULL, snapshot_json = NULL, content_hash = NULL WHERE id = ?", ID),
  refused("DELETE FROM report_record_events WHERE report_id = ?", ID), refused("INSERT OR REPLACE INTO report_record_events SELECT * FROM report_record_events WHERE report_id = ?", ID)];
check("a stored report and its history cannot be edited or replaced, even by direct SQL", tries.every(Boolean), tries);
const store = new D1ReportRecords(db);
check("the history is one unbroken chain", (await store.verifyChain(ID)).ok && (await store.history(ID))[0].action === "created", await store.verifyChain(ID));
await Promise.all([1, 2, 3, 4].map(() => call("u-a", "POST", `/${ID}/verify`, { format: "json" })));
check("four checks at once leave four entries and an unbroken chain", (await store.verifyChain(ID)).ok && (await store.history(ID)).filter((e) => e.action === "verified").length === 9, (await store.history(ID)).length);
{ // damage a row the way only a storage fault could
  const T0 = twins[0].body.id;
  db.db.exec("DROP TRIGGER report_records_fixed");
  db.db.prepare("UPDATE report_records SET snapshot_json = json_set(snapshot_json, '$.rating.band', 'AAA') WHERE id = ?").run(T0);
  const read = await call("u-a", "GET", `/${T0}/download?format=json`), ver = await call("u-a", "POST", `/${T0}/verify`, {});
  check("a damaged copy is never served, is recorded, and the check names the field", read.status === 500 && read.body.error === "integrity_check_failed" && !read.text.includes("AAA") && ver.body.matches === false && ver.body.stored_intact === false
    && ver.body.differences.some((d) => d.path === "/rating/band") && (await store.history(T0)).some((e) => e.action === "integrity_failure"), [read.body, ver.body]);
}

// ── limits, deletion, expiry ────────────────────────────────────────────────
{
  const tpl = row(ID), cols = Object.keys(tpl);
  const ins = db.db.prepare(`INSERT INTO report_records (${cols}) VALUES (${cols.map(() => "?")})`);
  for (let i = 0; i < MAX_REPORTS - 1; i++) ins.run(...cols.map((c) => (c === "id" ? "rpt_" + String(i).padStart(26, "0") : c === "owner_user_id" ? "u-b" : c === "request_key" ? `fill-${i}` : tpl[c])));
  const rs = await Promise.all([call("u-b", "POST", "", ask()), call("u-b", "POST", "", ask())]);
  check("two requests for the last free place: one is saved, one is refused", rs.map((r) => r.status).sort().join() === "201,409" && rs.some((r) => r.body.error === "report_limit_reached") && db.db.prepare("SELECT COUNT(*) AS n FROM report_records WHERE owner_user_id = 'u-b'").get().n === MAX_REPORTS, rs.map((r) => r.body));
}
const dels = await Promise.all([call("u-a", "DELETE", `/${ID}`), call("u-a", "DELETE", `/${ID}`)]);
const tomb = row(ID);
check("deleting removes the content, once; the owner is told, the public check forgets it", dels.map((r) => r.status).sort().join() === "200,410" && tomb.snapshot_json === null && tomb.subject_id === null && tomb.content_hash === null && (await call("u-a", "GET", `/${ID}`)).status === 410 && (await pub(ID, H)).body.known === false
  && (await store.history(ID)).filter((e) => e.action === "deleted").length === 1, dels.map((r) => r.body));
check("a retried request does not bring a deleted report back", (await call("u-a", "POST", "", first)).status !== 201 && row(ID).deleted_at !== null);
const LATE = T + 31 * DAY;
check("past its date a report is no longer read, listed or confirmed, before any clean-up", (await call("u-a", "GET", `/${whOk.body.id}`, undefined, { now: LATE })).body.error === "expired" && (await call("u-a", "GET", "", undefined, { now: LATE })).body.matched === 0 && (await pub(whOk.body.id, whOk.body.content_hash, { now: LATE })).body.known === false);
const p1 = await purgeReportRecords(env, LATE);
let purged = p1.purged; while (purged < 1000) { const p = await purgeReportRecords(env, LATE); purged += p.purged; if (!p.more) break; }
check("the clean-up removes expired content in bounded passes and records it", p1.purged === 100 && p1.more && db.db.prepare("SELECT COUNT(*) AS n FROM report_records WHERE snapshot_json IS NOT NULL").get().n === 0 && (await store.history(whOk.body.id)).at(-1).action === "expired", { p1, purged });

// ── account export and deletion ─────────────────────────────────────────────
const live = await call("u-a", "POST", "", ask()), theirs = db.db.prepare("SELECT COUNT(*) AS n FROM report_records WHERE owner_user_id = 'u-b'").get().n;
const exp = await SECTIONS.stored_reports.read(db, "u-a");
check("the account export holds each report as made, with its history, and nobody else's", exp.length === 5 && exp.find((r) => r.id === live.body.id).snapshot.rating && exp.find((r) => r.id === ID).history.at(-1).action === "deleted" && contentHash({ ...exp.find((r) => r.id === live.body.id), record_schema: "report-record/1", subject: SUBJECT }) === live.body.content_hash, exp.map((r) => r.id));
const counts = await eraseAccountRiskData(db, "u-a");
await eraseAccount(db, { userId: "u-a", wallets: [] });
const left = (t) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE owner_user_id = 'u-a'`).get().n;
check("account deletion removes every row and its history, and leaves other members' reports", counts.report_records === 5 && left("report_records") === 0 && left("report_record_events") === 0 && db.db.prepare("SELECT COUNT(*) AS n FROM report_records WHERE owner_user_id = 'u-b'").get().n === theirs, counts);
{
  const down = { ...env, HEALTH_DB: new Proxy(db, { get(t, p) { if (p === "prepare") return (sql) => { if (/report_record/.test(sql)) throw new Error("down"); return t.prepare(sql); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } }) };
  check("a storage failure is 503, never an empty list or an unknown report", (await call("u-b", "GET", "", undefined, { e: down })).status === 503 && (await pub(ID, H, { e: down })).status === 503);
}
console.log(`\nreport-records-route: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
