// The client-report workflow in Cloudflare's own runtime (#780, #781): workerd, its D1, a private R2 bucket and a queue,
// all local. One entry Worker serves the real report routes and the real queue consumer; only the renderer and the
// allowance are fixtures, because neither exists yet. Every migration is applied first. Synthetic accounts; no network.
// node test/pro-issue-workerd.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import * as H from "../scripts/workerd-harness.mjs";
import { createSession, signSessionToken } from "../worker/lib/auth.js";
import { digestOf } from "../assets/js/pro/canon.js";
import { consentDigest } from "../worker/lib/pro/books.js";
import { ed25519Signer, verifyIssued } from "../worker/lib/pro/issuance.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 700)}`); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pro-issue-workerd-"));
const prod = H.readProdConfig();
// The renderer: runs one statement or waits for ever when the test asks for it, then makes the file.
await build({
  stdin: { resolveDir: H.ROOT, loader: "js", contents: `
    import { handleReportsV2, runIssueQueue } from "./worker/handlers/reports-v2.js";
    import { requireSession } from "./worker/lib/auth.js";
    const quota = { "issued.reports": { remaining: 100 }, "archive.bytes": { remaining: 1e9 } };
    export default {
      fetch: (request, env) => handleReportsV2(request, env, { session: requireSession, queue: env.PRO_REPORTS_QUEUE, quota }),
      queue: (batch, env) => runIssueQueue(batch, env, {
        charge: (job) => env.STEP.put("charge:" + job.job_id + ":" + crypto.randomUUID(), "1"),
        render: async (job, format) => {
          const step = await env.STEP.get("during", "json");
          if (step?.hang) { await env.STEP.put("hanging", "1"); await new Promise((r) => setTimeout(r, 600000)); }
          if (step?.sql) { await env.STEP.delete("during"); await env.HEALTH_DB.prepare(step.sql).bind(...step.args).run(); }
          return new TextEncoder().encode(JSON.stringify({ format, revision: job.revision_digest }));
        },
      }),
    };` },
  bundle: true, format: "esm", target: "es2022", platform: "neutral", mainFields: ["module", "main"], conditions: ["workerd", "worker", "browser"], external: ["node:*", "cloudflare:*"], outfile: path.join(dir, "entry.js"), logLevel: "error",
});

const SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"; // RFC 8032 test vector 1
const signer = ed25519Signer(SECRET, "key_fixture"), keyring = { key_fixture: signer.publicKeyHex };
const ORIGIN = "https://defiscoring.com", outbound = [];
const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
let mf, db, bucket, step, worker;
async function start() {
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    ...H.OFFLINE_RUNTIME_OPTIONS, modules: true, modulesRoot: dir, scriptPath: path.join(dir, "entry.js"),
    compatibilityDate: prod.compatibility_date, compatibilityFlags: prod.compatibility_flags || [],
    d1Databases: { HEALTH_DB: "local-pro" }, r2Buckets: ["PRO_REPORTS_R2"],
    kvNamespaces: ["STEP"],
    queueProducers: { PRO_REPORTS_QUEUE: "reports" }, queueConsumers: { reports: { maxBatchSize: 10, maxBatchTimeout: 0 } },
    bindings: { SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN, PRO_CLIENT_BOOK_ACCOUNTS: '["u-advisor"]', PRO_ISSUANCE_ACCOUNTS: '["u-advisor"]', PRO_REPORTS_SIGNING_KEY: SECRET, PRO_REPORTS_SIGNING_KEY_ID: "key_fixture",
      PRO_REPORT_FLAGS: JSON.stringify({ pro_reports: true, client_books: true, report_issuance: true, report_sharing: true, consent_center: true }) },
    outboundService: (req) => { outbound.push(req.url); return new Response("disabled", { status: 503 }); },
  }), resourcePersistencePath: path.join(dir, "state") });
  await mf.ready;
  [db, bucket, step, worker] = [await mf.getD1Database("HEALTH_DB"), await mf.getR2Bucket("PRO_REPORTS_R2"), await mf.getKVNamespace("STEP"), await mf.getWorker()];
}

try {
  await start();
  const mig = await H.applyMigrations(db, H.migrationFiles());
  check("every migration applies in workerd's D1", mig.failedAt === null && mig.applied.length === H.migrationFiles().length, mig);

  const T = Date.now(), DAY = 864e5, iso = (ms) => new Date(ms).toISOString();
  const run = (sql, ...a) => db.prepare(sql).bind(...a).run(), one = (sql, ...a) => db.prepare(sql).bind(...a).first(), all = async (sql, ...a) => (await db.prepare(sql).bind(...a).all()).results;
  const cookies = {};
  for (const uid of ["u-advisor", "u-analyst", "u-reviewer", "u-client", "u-stranger"]) {
    await run("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)", uid, T, T);
    await run("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, 'plus', 'active', ?, ?, ?)", uid, T + 40 * DAY, T, T);
    const s = await createSession({ HEALTH_DB: db, SESSION_HMAC_KEY: "k" }, { userId: uid, walletAddress: null, request: new Request(ORIGIN + "/") });
    cookies[uid] = "ds_session=" + signSessionToken(s.id, "k");
  }
  const call = async (uid, method, p, body, auth) => {
    const res = await mf.dispatchFetch(ORIGIN + "/api/v2/reports" + p, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { origin: ORIGIN, ...(uid && { cookie: cookies[uid] }), ...(auth && { authorization: `Bearer ${auth}` }), ...(body !== undefined && { "content-type": "application/json" }) } });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* no body */ }
    return { status: res.status, body: json, text };
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v || Date.now() > end) return v; await sleep(40); } };
  let ids = 0;
  const deliver = async (...jobs) => {
    const r = await worker.queue("reports", jobs.map((job_id) => ({ id: `m${++ids}`, timestamp: new Date(), attempts: 1, body: { job_id } })));
    return { acked: r.explicitAcks?.length ?? 0, retried: r.retryMessages?.length ?? 0 };
  };
  const files = async (id) => (await bucket.list({ prefix: "issued/" })).objects.filter((o) => o.key.includes(id)).length;
  const charges = async (id) => (await step.list({ prefix: `charge:${id}` })).keys.length;
  const row = (id) => one("SELECT * FROM pro_issue_jobs WHERE job_id = ?", id);
  const issued = (id) => all("SELECT * FROM pro_issued WHERE job_id = ? ORDER BY format", id);
  const result = async (id) => [(await row(id)).state, (await row(id)).last_error, (await issued(id)).length, await files(id), await charges(id)].join();

  // ── book, people, review ──────────────────────────────────────────────────
  const opened = await call("u-advisor", "POST", "/books", { client_alias: "Client A" });
  const BOOK = opened.body.book?.book_id ?? opened.body.book_id;
  const add = (user_id, role) => call("u-advisor", "POST", `/books/${BOOK}/members`, { user_id, role, expires_at: iso(T + 30 * DAY) });
  const added = [await add("u-analyst", "analyst"), await add("u-reviewer", "reviewer"), await add("u-client", "client_viewer")];
  check("the advisor opens a client book and adds three people", opened.status === 201 && added.every((r) => r.status === 201), [opened, added]);
  for (const scope of ["archive", "client_share"]) await call("u-advisor", "POST", "/consents", { scope, book_id: BOOK, text_digest: consentDigest(scope) });
  let n = 0;
  const decide = (uid, rv, digest, to, v, extra = {}) => call(uid, "POST", `/reviews/${rv}/state`, { to, expected_version: v, revision_digest: digest, ...extra });
  const review = async () => {
    const digest = "sha256:" + (++n).toString(16).padStart(64, "0");
    const r = await call("u-analyst", "POST", `/books/${BOOK}/reviews`, { revision_digest: digest, manifest_digest: digest });
    await decide("u-analyst", r.body.review.review_id, digest, "submitted", 1);
    return { id: r.body.review.review_id, digest };
  };
  const ask = (rv, key = `workerd-${rv.id}`) => call("u-advisor", "POST", "", { idempotency_key: key, book_id: BOOK, review_id: rv.id, formats: ["csv", "json"], archive: true });
  const approved = async () => { const rv = await review(); await decide("u-reviewer", rv.id, rv.digest, "approved", 2); return rv; };
  const first = await review();
  const early = await ask(first), own = await decide("u-analyst", first.id, first.digest, "approved", 2);
  const both = await Promise.all([decide("u-reviewer", first.id, first.digest, "approved", 2), decide("u-reviewer", first.id, first.digest, "rejected", 2, { reason: "fixture" })]);
  check("no copy before approval, and the author cannot approve", early.status === 409 && own.status === 403, [early.body, own.body]);
  check("two decisions at once: D1 lets exactly one stand", both.filter((r) => r.status === 200).length === 1 && both.filter((r) => r.status === 409).length === 1, both.map((r) => [r.status, r.body]));

  // ── through the queue ─────────────────────────────────────────────────────
  const rv = await approved(), sent = await ask(rv), id = sent.body.id;
  await until(async () => (await row(id))?.state === "finalized");
  const copies = await issued(id);
  check("the request is accepted, travels the queue and ends as two signed copies in the bucket", sent.status === 202 && (await result(id)) === "finalized,,2,2,1", [sent.body, await result(id)]);
  const object = await bucket.get(copies[1].object_key);
  check("the stored file verifies against its signature", verifyIssued({ bytes: new Uint8Array(await object.arrayBuffer()), manifest: JSON.parse(copies[1].manifest_json), signature: copies[1].signature }, keyring).ok, null);
  await Promise.all([1, 2, 3, 4].map(() => deliver(id)));
  check("four repeated deliveries change nothing", (await result(id)) === "finalized,,2,2,1" && (await ask(rv)).body.state === "finalized", await result(id));

  // A job that is not on the queue, so that the test decides who delivers it and when.
  const hold = async (rvx) => { const j = `job_${(++n).toString(16).padStart(24, "0")}`; await run(`INSERT INTO pro_issue_jobs (job_id, org_id, idempotency_key, payload_digest, book_id, review_id, revision_digest, formats, archive, state, created_at, updated_at) VALUES (?, 'u-advisor', ?, ?, ?, ?, ?, '["csv","json"]', 1, 'queued', ?, ?)`, j, `held-${j}`, digestOf({ book_id: BOOK, review_id: rvx.id, revision_digest: rvx.digest, formats: ["csv", "json"], archive: true }), BOOK, rvx.id, rvx.digest, iso(T), iso(T)); return j; };
  const raced = await hold(await approved());
  await Promise.all([1, 2, 3, 4, 5].map(() => deliver(raced)));
  check("five deliveries at once make one set of copies and one charge", (await result(raced)) === "finalized,,2,2,1" && (await row(raced)).attempts === 1, await result(raced));

  // ── something ends while the file is being made ───────────────────────────
  const ending = async (sql, args) => { const v = await approved(), j = await hold(v); await step.put("during", JSON.stringify({ sql, args: args(v) })); await deliver(j); return result(j); };
  const wd = await ending("UPDATE pro_reviews SET state = 'withdrawn', version = version + 1 WHERE review_id = ?", (v) => [v.id]);
  check("approval withdrawn while rendering: no copy, no file, no charge", wd === "withdrawn,withdrawn,0,0,0", wd);
  const cons = await ending("UPDATE pro_consent_receipts SET revoked_at = ? WHERE user_id = 'u-advisor' AND scope = 'archive' AND revoked_at IS NULL", () => [iso(Date.now())]);
  check("archive consent withdrawn while rendering: the same", cons === "denied,archive_consent_withdrawn,0,0,0", cons);
  await call("u-advisor", "POST", "/consents", { scope: "archive", book_id: BOOK, text_digest: consentDigest("archive") });
  const plan = await ending("UPDATE subscriptions SET status = 'canceled' WHERE user_id = ?", () => ["u-advisor"]);
  check("the plan ended while rendering: the same", /^denied,[a-z_]+,0,0,0$/.test(plan), plan);
  await run("UPDATE subscriptions SET status = 'active' WHERE user_id = 'u-advisor'");
  const gone = await ending("UPDATE pro_mandates SET revoked_at = ? WHERE user_id = 'u-reviewer' AND revoked_at IS NULL", () => [iso(Date.now())]);
  await add("u-reviewer", "reviewer");
  const ran = await ending("INSERT INTO pro_mandates (mandate_id, book_id, user_id, role, purpose, expires_at, grant_revision, created_at) VALUES ('md_short', ?, 'u-reviewer', 'reviewer', 'client_review', ?, 99, ?)", () => [BOOK, iso(Date.now() - 1), iso(T)]);
  await add("u-reviewer", "reviewer");
  check("the reviewer removed, or out of time, while rendering: the same", gone === "denied,reviewer_not_authorized,0,0,0" && ran === gone, [gone, ran]);
  const broken = await hold(await approved()); await run("UPDATE pro_issue_jobs SET formats = '{' WHERE job_id = ?", broken); await deliver(broken);
  check("a damaged job record is refused, not retried for ever", (await result(broken)) === "denied,job_record_damaged,0,0,0", await result(broken));

  // ── the runtime is killed halfway ─────────────────────────────────────────
  const crashed = await hold(await approved());
  await step.put("during", '{"hang":true}');
  deliver(crashed).catch(() => {});
  const hung = await until(() => step.get("hanging"));
  await mf.dispose(); await start();
  await step.delete("during");
  const after = await row(crashed);
  check("the runtime stops during rendering: the job is still marked as being worked on, and nothing was issued", !!hung && after.state === "rendering" && (await issued(crashed)).length === 0, after);
  const soon = await deliver(crashed);
  check("a delivery before the lease ends does not take the job", (await row(crashed)).attempts === 1 && (await issued(crashed)).length === 0, soon);
  await run("UPDATE pro_issue_jobs SET lease_until = ? WHERE job_id = ?", iso(Date.now() - 1000), crashed);
  await deliver(crashed);
  check("after the lease a new delivery finishes it, once", (await result(crashed)) === "finalized,,2,2,1" && (await row(crashed)).attempts === 2, await result(crashed));

  // ── recipient ─────────────────────────────────────────────────────────────
  const art = copies[1].artifact_id;
  const link = async () => (await call("u-advisor", "POST", `/issued/${art}/links`, { expires_at: iso(Date.now() + DAY) })).body;
  const read = (t) => call(null, "GET", `/${art}/files/json`, undefined, t);
  const L1 = await link(), L2 = await link(), got = await read(L1.token);
  check("a recipient without an account reads the exact revision; a made-up link gets nothing", got.status === 200 && got.body.revision === rv.digest && (await read("made-up")).status === 404, got);
  await call("u-advisor", "DELETE", `/links/${L2.grant_id}`);
  check("a revoked link stops at once; the other goes on", (await read(L2.token)).status === 404 && (await read(L1.token)).status === 200, null);
  const short = (await call("u-advisor", "POST", `/issued/${art}/links`, { expires_at: iso(Date.now() + 1500) })).body, inTime = (await read(short.token)).status;
  await sleep(1600);
  check("a link works until its end time and not after", inTime === 200 && (await read(short.token)).status === 404, inTime);
  check("a client viewer sees the copy; a stranger learns nothing", (await call("u-client", "GET", `/books/${BOOK}/issued`)).body.issued?.length >= 1 && (await call("u-stranger", "GET", `/books/${BOOK}/issued`)).status === 404, null);
  const shut = async (sql, back) => { await run(...sql); const r = (await read(L1.token)).status; await run(...back); return r; };
  const planEnd = await shut(["UPDATE subscriptions SET status = 'canceled' WHERE user_id = 'u-advisor'"], ["UPDATE subscriptions SET status = 'active' WHERE user_id = 'u-advisor'"]);
  check("no file while the advisor's plan has ended", planEnd === 404 && (await read(L1.token)).status === 200, planEnd);
  await call("u-advisor", "DELETE", `/books/${BOOK}/members/u-reviewer`);
  const noReviewer = (await read(L1.token)).status; await add("u-reviewer", "reviewer");
  check("no file while the reviewer who approved it has no role", noReviewer === 404 && (await read(L1.token)).status === 200, noReviewer);
  const kept = await (await bucket.get(copies[1].object_key)).arrayBuffer(); await bucket.put(copies[1].object_key, "changed");
  const altered = await read(L1.token); await bucket.put(copies[1].object_key, kept);
  check("a file changed in storage is not served", altered.status === 503 && altered.body.error === "checksum_mismatch" && (await read(L1.token)).status === 200, altered);
  await call("u-advisor", "DELETE", "/consents/client_share?book=" + BOOK);
  check("withdrawing the sharing consent closes every link", (await read(L1.token)).status === 404, null);
  await call("u-advisor", "POST", "/consents", { scope: "client_share", book_id: BOOK, text_digest: consentDigest("client_share") });
  const L4 = await link(), before = await read(L4.token);
  const pulled = await call("u-advisor", "POST", `/issued/${art}/corrections`, { kind: "withdrawal", reason: "Issued in error" });
  check("withdrawing the report closes the new link too", before.status === 200 && pulled.status === 201 && (await read(L4.token)).status === 404, [before.status, pulled]);
  check("nothing left the machine", outbound.length === 0, outbound);
} finally { await mf?.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`\npro-issue-workerd: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
