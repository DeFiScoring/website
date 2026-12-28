#!/usr/bin/env node
// Client reports in a real Chromium against the real Worker router and migrations (#779, #781, #782):
// books, people, independent review, issued copies, links, recipient page, comparison and schedules.
// Every /api/ request of the page goes to worker.fetch with that person's session. Synthetic accounts; no network.
//   node scripts/build-site.mjs && node test/client-reports.cjs     (SHOTS=<dir> also writes screenshots)
"use strict";
const path = require("node:path");
const fs = require("node:fs");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const T = H.counter();
const ok = T.check;
for (const p of ["dashboard/client-reports", "dashboard/report-periods", "trust/shared-report"]) H.requireBuilt(`${p}/index.html`);

(async () => {
  const load = (p) => import(path.join("..", p));
  const { D1, KV } = await load("test/d1.mjs");
  const worker = (await load("worker/index.js")).default;
  const { createSession, signSessionToken } = await load("worker/lib/auth.js");
  const { approvalRecheck, createIssueJob, ed25519Signer, processIssueJob } = await load("worker/lib/pro/issuance.js");
  const { correct, createGrant, revokeGrant } = await load("worker/lib/pro/distribution.js");
  const { openReview, transition } = await load("worker/lib/pro/books.js");
  const { runSchedules } = await load("worker/handlers/reports-v2.js");
  const { buildRevision } = await load("assets/js/pro/revision.js");
  const { createLibrary, memoryStorage } = await load("assets/js/pro/library.js");
  const { SAMPLE_INPUT } = await load("assets/js/pro/sample.js");
  const { nextPeriodOf, periodOf } = await load("assets/js/pro/periods.js");
  globalThis.fetch = async () => { throw new Error("network disabled in test"); };

  // ── the server ────────────────────────────────────────────────────────────
  const db = new D1("./migrations");
  const T0 = Date.now(), DAY = 864e5, ORIGIN = "https://defiscoring.com", iso = (ms) => new Date(ms).toISOString();
  const sql = (q, ...a) => db.db.prepare(q).all(...a);
  for (const uid of ["u-owner", "u-analyst", "u-reviewer", "u-client", "u-stranger"]) {
    db.db.prepare("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)").run(uid, T0, T0);
    db.db.prepare("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, 'pro', 'active', ?, ?, ?)").run(uid, T0 + 40 * DAY, T0, T0);
  }
  const objects = new Map(), digests = new Map();
  const r2 = { async put(k, b, m) { objects.set(k, b); digests.set(k, m.sha256); }, async head(k) { return objects.has(k) ? { sha256: digests.get(k) } : null; }, async get(k) { return objects.has(k) ? { bytes: objects.get(k) } : null; } };
  const FLAGS = { pro_reports: true, client_books: true, report_issuance: true, report_sharing: true, consent_center: true, report_sync: true };
  const SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN, PRO_REPORT_FLAGS: JSON.stringify(FLAGS), PRO_CLIENT_BOOK_ACCOUNTS: '["u-owner"]', PRO_ISSUANCE_ACCOUNTS: '["u-owner"]', PRO_REPORTS_R2: r2, PRO_REPORTS_SIGNING_KEY: SECRET, PRO_REPORTS_SIGNING_KEY_ID: "key_fixture" };
  const cookies = {};
  for (const uid of ["u-owner", "u-analyst", "u-reviewer", "u-client", "u-stranger"]) cookies[uid] = "ds_session=" + signSessionToken((await createSession(env, { userId: uid, walletAddress: null, request: new Request(ORIGIN + "/") })).id, "k");

  // ── the browser ───────────────────────────────────────────────────────────
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const calls = [];
  /** o.env replaces settings, o.gate(path) may delay an answer, o.down(request) answers nothing, o.lose(request) is carried out but its answer is lost. */
  async function person(uid, url, o = {}) {
    const api = async (u, route) => {
      const q = route.request(), h = await q.allHeaders(), body = q.postData();
      calls.push({ uid, method: q.method(), path: u.pathname + u.search, body, auth: h.authorization });
      if (o.down?.(q)) return route.abort();
      const res = await worker.fetch(new Request(ORIGIN + u.pathname + u.search, { method: q.method(), body: body ?? undefined, headers: { ...(q.method() !== "GET" && { origin: ORIGIN }), ...(uid && { cookie: cookies[uid] }), ...(h.authorization && { authorization: h.authorization }), ...(body && { "content-type": "application/json" }) } }), { ...env, ...o.env }, { waitUntil() {}, passThroughOnException() {} });
      const buf = Buffer.from(await res.arrayBuffer());
      await o.gate?.(u.pathname);
      if (o.lose?.(q)) return route.abort();
      return route.fulfill({ status: res.status, headers: { "content-type": res.headers.get("content-type") || "text/plain" }, body: buf }).catch(() => {});
    };
    const s = await H.newPage(browser, base, { width: o.width || 1280, height: o.height || 900, api });
    await s.ctx.addInitScript(([rows]) => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); for (const [k, v] of rows) if (localStorage.getItem(k) == null) localStorage.setItem(k, v); } catch (_) {} }, [o.storage || []]);
    await s.page.goto(base + url);
    return s;
  }
  const press = (page, name, root = "body") => page.locator(root).getByRole("button", { name, exact: true }).click();
  const seen = (page, text, root = "body") => page.locator(root).getByText(text).first().waitFor({ timeout: 8000 });
  const inner = (page, sel) => page.locator(sel).innerText();
  const saveFile = async (page, act) => { const [d] = await Promise.all([page.waitForEvent("download"), act()]); return { name: d.suggestedFilename(), bytes: fs.readFileSync(await d.path()) }; };
  const shot = async (page, name) => { if (!process.env.SHOTS) return; await page.evaluate(() => scrollTo(0, 0)); await page.waitForTimeout(150); await page.screenshot({ path: path.join(process.env.SHOTS, name + ".png"), fullPage: true }); };

  // Two saved reports on the analyst's device, one month apart.
  const input = (f) => { const x = JSON.parse(JSON.stringify(SAMPLE_INPUT)); x.notes = [{ id: "n_int", text: "Internal only: call before sending", visibility: "owner" }]; f?.(x); return x; };
  const change = (x) => { const p = x.positions.find((q) => q.status === "assessed" && q.quantity && q.price); p.quantity = "123"; delete p.value; x.cutoff = x.observed_at = "2027-01-01T00:00:00Z"; };
  const saved = (uid, list = [["December review", input()], ["January review", input(change)]], sections) => {
    const st = memoryStorage(), keys = new Map();
    const lib = createLibrary({ storage: { getItem: (k) => st.getItem(k), setItem: (k, v) => { st.setItem(k, v); keys.set(k, v); }, removeItem: (k) => st.removeItem(k) }, accountId: uid });
    const out = list.map(([name, x, parent_revision = null], i) => {
      const r = buildRevision({ ...x, ...(sections && { sections }), parent_revision });
      if (!r.ok) throw new Error(r.error);
      lib.save({ id: `dr_fix${i}`, name, input: x, layout: { sections: sections || x.sections || r.revision.sections }, scenarios: [], scope: { cutoff: x.cutoff, subjects: [] }, status: "previewed", revision_digest: r.revision.digest, ...(parent_revision && { parent_revision }) });
      return r.revision;
    });
    return { rows: [...keys], revisions: out };
  };
  const A = saved("u-analyst");

  // ── off, signed out, unreachable ──────────────────────────────────────────
  {
    const off = await person("u-owner", "/dashboard/client-reports/", { env: { PRO_REPORT_FLAGS: "{}" } });
    await seen(off.page, "Client reports are not available");
    ok("switched off: one plain message and a way back to personal reports", /Personal reports work without it/.test(await inner(off.page, "#cr-root")) && await off.page.locator("#cr-books").isHidden());
    await off.ctx.close();
    const out = await person(null, "/dashboard/client-reports/");
    await seen(out.page, "Sign in to see client reports");
    ok("signed out: asks to sign in and shows no client area", await out.page.locator("#cr-books").isHidden());
    await out.ctx.close();
    let down = true;
    const lost = await person("u-owner", "/dashboard/client-reports/", { down: () => down });
    await seen(lost.page, "could not be reached");
    down = false;
    await press(lost.page, "Try again", "#cr-root");
    await seen(lost.page, "You have no clients yet");
    ok("no connection: says so, and Try again recovers", true);
    await lost.ctx.close();
  }

  // ── owner: client and people ──────────────────────────────────────────────
  const owner = await person("u-owner", "/dashboard/client-reports/");
  const op = owner.page;
  await seen(op, "You have no clients yet");
  await op.getByText("Add a client", { exact: true }).click();
  await press(op, "Add client");
  await seen(op, "Enter a label of 1 to 80 characters");
  await op.fill("#cr-alias", "Synthetic <b>client</b>");
  await press(op, "Add client");
  await seen(op, "Your role: Owner");
  ok("a client is added and opened; its label is shown as text", (await inner(op, "#cr-book-h")) === "Synthetic <b>client</b>");
  const BOOK = sql("SELECT book_id FROM pro_books")[0].book_id;
  const addPerson = async (id, role) => {
    await op.getByText("Add someone", { exact: true }).click();
    await op.fill("#cr-uid", id);
    await op.getByRole("radio", { name: new RegExp(`^${role}`) }).check();
    await press(op, "Add person");
  };
  await addPerson("u-ghost", "Analyst");
  await seen(op, "No account has this member ID");
  await op.getByText("Add someone", { exact: true }).click(); // close again, so addPerson opens it
  for (const [id, role] of [["u-analyst", "Analyst"], ["u-reviewer", "Reviewer"], ["u-client", "Client viewer"]]) {
    await addPerson(id, role);
    await seen(op, id, "#cr-book .pr-list");
  }
  ok("an unknown member is refused with the next step; three people are added", sql("SELECT role FROM pro_mandates WHERE revoked_at IS NULL").length === 4);

  // ── analyst: start and send ───────────────────────────────────────────────
  const an = await person("u-analyst", `/dashboard/client-reports/?book=${BOOK}`, { storage: A.rows });
  const ap = an.page;
  await seen(ap, "Your role: Analyst");
  ok("the analyst sees no people or permissions", !/People|Permissions/.test(await inner(ap, "#cr-book")), await inner(ap, "#cr-book"));
  {
    const only = await person("u-analyst", `/dashboard/client-reports/?book=${BOOK}`, { storage: saved("u-analyst", [["Inbox sample", input((x) => { x.book_id = "bk_sample"; })]]).rows });
    await seen(only.page, "Your role: Analyst");
    ok("a report made from a sample page is not offered for a client, and the page says why", await only.page.locator("#cr-draft").count() === 0 && /Sample reports cannot be used/.test(await inner(only.page, "#cr-book")), await inner(only.page, "#cr-book"));
    await only.ctx.close();
  }
  await ap.selectOption("#cr-draft", "dr_fix0");
  await press(ap, "Start review");
  await seen(ap, "This file is the report under review", "#cr-review");
  const file1 = await saveFile(ap, () => press(ap, "Download review file"));
  await press(ap, "Send for review");
  await seen(ap, "Waiting for review", "#cr-state");
  const sent = calls.filter((c) => c.uid === "u-analyst" && c.body).map((c) => c.body).join(" ");
  ok("no figure, holding or note was sent to the server", !/Internal only|positions|quantity/.test(sent) && sent.includes(A.revisions[0].digest), sent);

  // ── reviewer ──────────────────────────────────────────────────────────────
  const re = await person("u-reviewer", "/dashboard/client-reports/", { width: 390, height: 844 });
  const rp = re.page;
  await press(rp, "Open review", "#cr-inbox");
  await seen(rp, "Next step", "#cr-review");
  const approve = rp.getByRole("button", { name: "Approve this revision" });
  ok("the reviewer's inbox opens the review; approval waits for the file", await approve.isDisabled());
  const pick = (page, sel, name, buffer) => page.setInputFiles(sel, { name, mimeType: "application/json", buffer });
  const edited = Buffer.from(file1.bytes.toString().replace("Internal only", "Harmless text"));
  await pick(rp, "#cr-file", "edited.json", edited);
  await seen(rp, "changed after the report was frozen");
  ok("an edited file is refused and approval stays closed", await approve.isDisabled());
  await pick(rp, "#cr-file", file1.name, file1.bytes);
  await seen(rp, "This file is the report under review");
  ok("the reviewer sees figures and internal notes from the file", /Internal only/.test(await inner(rp, "#cr-review")));
  await press(rp, "Request changes");
  await seen(rp, "Write a reason first");
  ok("a missing reason keeps focus on the reason", await rp.evaluate(() => document.activeElement.id) === "cr-reason");
  await rp.fill("#cr-reason", "Check the debt");
  await rp.keyboard.press("Tab");
  await press(rp, "Request changes");
  await seen(rp, "Reason: Check the debt", "#cr-history");
  ok("changes requested: state, history and an empty inbox", /Changes requested/.test(await inner(rp, "#cr-state")) && /Nothing is waiting/.test(await inner(rp, "#cr-inbox")));
  await shot(rp, "review-390");

  // ── a new revision replaces the first; the approval is for one exact revision ──
  await ap.reload();
  await seen(ap, "Your role: Analyst");
  await ap.selectOption("#cr-draft", "dr_fix1");
  ok("a report that names no earlier one is not said to replace any", await ap.locator("#cr-replaces").inputValue() === "");
  {
    const x = input((y) => { change(y); y.cutoff = y.observed_at = "2027-02-01T00:00:00Z"; });
    const only = await person("u-analyst", `/dashboard/client-reports/?book=${BOOK}`, { storage: saved("u-analyst", [["February review", x, A.revisions[0].digest]]).rows });
    await only.page.waitForSelector("#cr-replaces");
    ok("a report made from an earlier one proposes to replace that one, by its digest", await only.page.locator("#cr-replaces").inputValue() === A.revisions[0].digest, await only.page.locator("#cr-replaces").innerHTML());
    await only.ctx.close();
  }
  await ap.selectOption("#cr-replaces", A.revisions[0].digest);
  await press(ap, "Start review");
  await seen(ap, "This file is the report under review", "#cr-review");
  const file2 = await saveFile(ap, () => press(ap, "Download review file"));
  await press(ap, "Send for review");
  await seen(ap, "Waiting for review", "#cr-state");
  const RV = sql("SELECT review_id FROM pro_reviews WHERE revision_digest = ?", A.revisions[1].digest)[0].review_id;

  await rp.goto(base + "/dashboard/client-reports/");
  await press(rp, "Open review", "#cr-inbox");
  await seen(rp, "Next step", "#cr-review");
  await pick(rp, "#cr-file", file1.name, file1.bytes);
  await seen(rp, "another report, not the one under review");
  await pick(rp, "#cr-file", file2.name, file2.bytes);
  await seen(rp, "This file is the report under review");
  await pick(rp, "#cr-earlier", file1.name, file1.bytes);
  await rp.waitForSelector("#cr-changes");
  ok("the earlier file is refused as this one, then used to list the changes", /quantity/.test(await inner(rp, "#cr-changes")) && /123/.test(await inner(rp, "#cr-changes")));
  ok("390 px: the changes and the review fit the width", (await H.horizontalOverflow(rp)) <= 0);
  await shot(rp, "changes-390");
  // Someone else acts first: the analyst withdraws and sends again while the reviewer is reading.
  await press(ap, "Withdraw from review");
  await seen(ap, "Withdrawn", "#cr-state");
  await rp.getByRole("button", { name: "Approve this revision" }).click();
  await seen(rp, "The review was loaded again");
  ok("a decision on an old version changes nothing and shows the present state", (await inner(rp, "#cr-state")) === "Withdrawn" && sql("SELECT state FROM pro_reviews WHERE review_id = ?", RV)[0].state === "withdrawn");

  // Approve the first revision after it is sent again.
  await press(ap, "Open review", "#cr-inbox");
  await seen(ap, "Changes requested", "#cr-state");
  await press(ap, "Send for review again");
  await seen(ap, "Waiting for review", "#cr-state");
  await rp.goto(base + "/dashboard/client-reports/");
  await press(rp, "Open review", "#cr-inbox");
  await seen(rp, "Next step", "#cr-review");
  await pick(rp, "#cr-file", file1.name, file1.bytes);
  await seen(rp, "This file is the report under review");
  await rp.getByRole("button", { name: "Approve this revision" }).focus();
  await rp.keyboard.press("Enter");
  await seen(rp, "Approved", "#cr-state");
  const RV1 = sql("SELECT review_id, state FROM pro_reviews WHERE revision_digest = ?", A.revisions[0].digest)[0];
  ok("the keyboard approves the exact revision; focus moves to the review", RV1.state === "approved" && await rp.evaluate(() => document.activeElement.id) === "cr-review-h", RV1);

  // ── usage figures: asked only while they are recorded (#802) ──────────────
  {
    ok("figures off: the reviewer is not asked what the review led to, and nothing about it is sent", !calls.some((c) => /outcome|\/opened/.test(`${c.body} ${c.path}`)) && sql("SELECT COUNT(*) AS n FROM review_events")[0].n === 0);
    const { manifestDigest, reviewFile } = await load("assets/js/pro/client-work.js");
    const U = saved("u-analyst", [["March review", input((x) => { x.cutoff = x.observed_at = "2027-03-01T00:00:00Z"; })]]).revisions[0];
    const o = await openReview(db, { book_id: BOOK, revision_digest: U.digest, manifest_digest: manifestDigest(U), author: "u-analyst", now: iso(T0) });
    await transition(db, { review_id: o.review_id, to: "submitted", actor: "u-analyst", expected_version: 1, now: iso(T0) });
    const on = { REVIEW_TELEMETRY_ENABLED: "true", REVIEW_TELEMETRY_KEY: "fixture-key-".repeat(4) }, at = `/dashboard/client-reports/?book=${BOOK}`;
    const u = await person("u-reviewer", at, { width: 320, height: 640, env: on });
    const open = async (page) => { await page.click(`#cr-book [data-rv="${o.review_id}"]`); await page.waitForSelector("#cr-file"); await pick(page, "#cr-file", "march.json", Buffer.from(reviewFile(U))); await seen(page, "This file is the report under review"); };
    await open(u.page);
    ok("figures on: one optional question with four answers, none chosen, and what is kept", await u.page.locator("[name=cr-outcome]").count() === 4 && await u.page.locator("[name=cr-outcome]:checked").count() === 0 && /optional[\s\S]*No client name, holding or amount is stored[\s\S]*180 days/.test(await inner(u.page, "#cr-outcome")));
    ok("320 px: the question fits the width", (await H.horizontalOverflow(u.page)) <= 0);
    await u.page.locator("[name=cr-outcome]").first().focus();
    await u.page.keyboard.press("ArrowDown");
    await shot(u.page, "outcome-320");
    await press(u.page, "Approve this revision");
    await seen(u.page, "Approved", "#cr-state");
    const say = JSON.parse(calls.filter((c) => /\/state$/.test(c.path)).at(-1).body).outcome;
    ok("the keyboard chooses an answer; only the choice, a count and a yes or no are sent", JSON.stringify(say) === JSON.stringify({ disposition: "action_taken", evidence_items: U.evidence.length, evidence_permitted: true }), say);
    const row = () => sql("SELECT valid, retrievable FROM review_decisions")[0];
    ok("the review counts as completed and not yet as opened again", row()?.valid === 1 && row().retrievable === 0, row());
    await u.page.reload();
    await seen(u.page, "Your role: Reviewer");
    const [answer] = await Promise.all([u.page.waitForResponse((r) => /\/opened$/.test(r.url())), open(u.page)]);
    ok("opening the file of the approved report again is counted, and the question is gone", (await answer.json()).recorded === true && row().retrievable === 1 && await u.page.locator("#cr-outcome").count() === 0, row());
    ok("no page error with the figures on", u.errors.length === 0, u.errors);
    await u.ctx.close();
  }

  // ── owner: permissions and issue ──────────────────────────────────────────
  await op.reload();
  await seen(op, "Your role: Owner");
  await op.click(`[data-rv="${RV1.review_id}"]`);
  await op.waitForSelector("#cr-issue");
  await press(op, "Issue signed copies");
  await op.waitForSelector("#cr-issue-msg .pr-warn");
  ok("issuing without permission or allowance is refused in words", /permission|allowance/.test(await inner(op, "#cr-issue-msg")), await inner(op, "#cr-issue-msg"));
  await press(op, "I agree: keep issued copies");
  await seen(op, "Withdraw: keep issued copies");
  await press(op, "I agree: share issued copies");
  await seen(op, "Withdraw: share issued copies");
  // No allowance or renderer is approved, so the copies are made by the same job code the queue runs.
  const signer = ed25519Signer(SECRET, "key_fixture");
  const issue = async (n, review_id = RV1.review_id, revision_digest = A.revisions[0].digest) => {
    const j = await createIssueJob(db, { org_id: "u-owner", idempotency_key: `job-000${n}`, book_id: BOOK, review_id, revision_digest, formats: ["json"], archive: true, now: iso(T0 + n * 1000) });
    await processIssueJob(db, j.job.id, { now: iso(T0 + n * 1000), recheck: approvalRecheck(db), render: async () => new TextEncoder().encode(`{"copy":${n}}`), r2, signer, charge: async () => {} });
    return sql("SELECT * FROM pro_issued WHERE job_id = ?", j.job.id)[0];
  };
  const C1 = await issue(1), C2 = await issue(2);
  await op.reload();
  await seen(op, "Your role: Owner");
  const panel = (c) => `[data-panel="${c.artifact_id}"]`;
  const openPanel = async (c) => { await op.click(`[data-links="${c.artifact_id}"]`); await op.waitForSelector(panel(c) + " h4"); };
  const makeLink = async () => { await press(op, "Make a link", panel(C1)); await op.waitForSelector("#cr-link"); return op.inputValue("#cr-link"); };
  await openPanel(C1);
  const url1 = await makeLink();
  ok("a link holds only a random token after #", /^http:\/\/127\.0\.0\.1:\d+\/trust\/shared-report\/#[A-Za-z0-9_-]{43}$/.test(url1), url1);
  await shot(op, "owner-1280");

  // ── recipient ─────────────────────────────────────────────────────────────
  const rc = await person(null, url1.slice(base.length), { width: 390, height: 844 });
  const cp = rc.page;
  await seen(cp, "This is the current version");
  ok("the recipient needs no account; the token leaves the address", !cp.url().includes("#") && calls.at(-1).auth?.startsWith("Bearer ") && !calls.some((c) => c.path.includes(url1.split("#")[1])));
  ok("the page names no client, person or wallet", !/Synthetic|u-owner|u-client|bk_|0x[0-9a-f]{40}/i.test(await cp.content()));
  const got = await saveFile(cp, () => press(cp, "Download JSON"));
  await seen(cp, "Downloaded.");
  ok("the file downloads and its bytes and signature are checked in the browser", got.bytes.toString() === '{"copy":1}' && /unchanged|cannot check the signature/.test(await inner(cp, "#sr-get-msg")), await inner(cp, "#sr-get-msg"));
  await cp.locator("#sr-file").focus();
  ok("the file check can be reached by keyboard", await cp.evaluate(() => document.activeElement.id) === "sr-file");
  await cp.setInputFiles("#sr-file", { name: "x.json", mimeType: "application/json", buffer: Buffer.from('{"copy":9}') });
  await seen(cp, "Different file");
  await cp.setInputFiles("#sr-file", { name: "y.json", mimeType: "application/json", buffer: got.bytes });
  await cp.waitForFunction(() => !/Different file/.test(document.querySelector("#sr-result").innerText));
  ok("another file is 'Different file'; the issued one is not", /match/.test(await inner(cp, "#sr-result")), await inner(cp, "#sr-result"));
  ok("390 px: no sideways scrolling", (await H.horizontalOverflow(cp)) <= 0);
  await shot(cp, "recipient-390");
  const noKey = await person(null, url1.slice(base.length), { env: { PRO_REPORTS_SIGNING_KEY: "", PRO_REPORTS_PUBLIC_KEYS: "not json" } });
  await seen(noKey.page, "This is the current version");
  await noKey.page.setInputFiles("#sr-file", { name: "y.json", mimeType: "application/json", buffer: got.bytes });
  await seen(noKey.page, "Signature not checked");
  ok("a key that is not available says 'not checked', not 'changed' or 'verified'", /not available/.test(await inner(noKey.page, "#sr-result")));
  await noKey.ctx.close();
  const wrong = await person(null, url1.slice(base.length));
  await seen(wrong.page, "This is the current version");
  await wrong.page.evaluate(() => { location.hash = "x".repeat(43); });
  await seen(wrong.page, "This link does not open a report");
  ok("another link opened in the same tab replaces the first; a wrong one shows nothing", !(await wrong.page.content()).includes(C1.sha256));
  await wrong.ctx.close();
  // Keyboard focus: the connection lost and back, a damaged stored file, a stopped link.
  const key = C1.object_key, real = objects.get(key);
  const linkTo = (c) => createGrant(db, { artifact_id: c.artifact_id, book_id: BOOK, recipient_ref: "rcp_fixture", expires_at: iso(T0 + 7 * DAY), now: iso(Date.now()), random: () => require("node:crypto").randomBytes(32).toString("base64url") });
  for (const width of [320, 390, 1440]) {
    let down = true;
    const mine = await linkTo(C1);
    const f = await person(null, mine.link_path, { width, down: () => down }), q = f.page, focus = () => q.evaluate(() => document.activeElement.id || document.activeElement.tagName);
    await seen(q, "could not be reached");
    await q.locator("#sr-retry").focus(); await q.keyboard.press("Enter");
    await q.waitForFunction(() => document.activeElement.id === "sr-status");
    down = false;
    await q.locator("#sr-retry").focus(); await q.keyboard.press("Enter");
    await seen(q, "This is the current version");
    const opened = await focus(), spoken = await q.waitForFunction(() => document.querySelector("#pro-live").textContent).then((x) => x.jsonValue());
    ok(`${width} px: after Try again the report opens, is announced and has focus`, opened === "sr-status" && /current version/.test(spoken), { opened, spoken });
    await q.keyboard.press("Tab");
    const reached = await focus();
    await saveFile(q, () => q.keyboard.press("Enter"));
    await seen(q, "Downloaded.");
    ok(`${width} px: Download is the next stop by keyboard and keeps focus after the download`, reached === "sr-get" && await focus() === "sr-get", { reached, after: await focus() });
    down = true;
    await q.keyboard.press("Enter"); await seen(q, "Nothing was downloaded");
    ok(`${width} px: a failed download keeps focus on Download, ready for another try`, await focus() === "sr-get" && await q.locator("#sr-get[aria-disabled]").count() === 0, await focus());
    down = false;
    objects.set(key, new TextEncoder().encode("tampered"));
    let handed = 0; q.on("download", () => { handed++; });
    await q.keyboard.press("Enter"); await seen(q, "could not be read just now");
    objects.set(key, real);
    ok(`${width} px: a damaged stored file is not handed over by keyboard, and focus stays on Download`, handed === 0 && await focus() === "sr-get", { handed, at: await focus() });
    await revokeGrant(db, { grant_id: mine.grant_id, now: iso(Date.now()) });
    await q.keyboard.press("Enter"); await seen(q, "This link does not open a report");
    ok(`${width} px: a stopped link closes the open page by keyboard; focus moves to the message and no details stay`, handed === 0 && await focus() === "sr-status" && await q.locator("#sr-check").isHidden() && !(await q.content()).includes(C1.sha256), await focus());
    await f.ctx.close();
  }
  // The stored object was changed behind the server.
  objects.set(key, new TextEncoder().encode("tampered"));
  await press(cp, "Download JSON");
  await seen(cp, "nothing was downloaded");
  objects.set(key, real);
  ok("a damaged stored file is not handed over", true);

  // ── correction, then stop the link ────────────────────────────────────────
  await op.getByText("Correct or withdraw this copy").first().click();
  await op.selectOption(`${panel(C1)} #cr-kind`, C2.artifact_id);
  const hint = await op.locator(`${panel(C1)} #cr-why`).evaluate((x) => document.getElementById(x.getAttribute("aria-describedby"))?.innerText);
  ok("the reason field says who sees it, and that it is kept and must name nobody", /Readers of a replaced copy see it/.test(hint) && /Do not name a person/.test(hint) && /kept after the account is deleted/.test(hint) && !/readers can see it/i.test(await inner(op, panel(C1))), hint);
  await op.fill(`${panel(C1)} #cr-why`, "Price source corrected");
  await press(op, "Confirm", panel(C1));
  await seen(op, "The copy is marked as replaced");
  ok("a correction counts the link holders to tell and does not claim a recall", /1 link holder still to tell/.test(await inner(op, "#cr-book-msg")) && /cannot be recalled/.test(await inner(op, "#cr-book-msg")));
  await cp.reload();
  await seen(cp, "This version was replaced");
  ok("the recipient sees the original date, the reason and that another copy replaced it", /Price source corrected/.test(await inner(cp, "#sr-history")) && /Issued/.test(await inner(cp, "#sr-history")) && /Another copy replaced it. Ask the sender for a link/.test(await inner(cp, "#sr-status")));
  const nextCopy = () => inner(cp, "#sr-next");
  ok("…and which copy replaces it: its fingerprint, date and state, and nothing that opens it", (await nextCopy()).includes(C2.sha256) && (await nextCopy()).includes(C2.issued_at.slice(0, 16).replace("T", " ")) && /Current/.test(await nextCopy()) && await cp.locator("#sr-next a, #sr-next button").count() === 0, await nextCopy());
  ok("…and the Download button says that it gives the replaced copy", (await inner(cp, "#sr-get")).trim() === "Download this replaced copy, JSON", await inner(cp, "#sr-get"));
  ok("390 px: the corrected copy fits the width", (await H.horizontalOverflow(cp)) <= 0);
  await shot(cp, "recipient-corrected-390");
  for (const width of [320, 1440]) {
    await cp.setViewportSize({ width, height: 900 });
    ok(`${width} px: the corrected copy fits the width`, (await H.horizontalOverflow(cp)) <= 0);
    if (width === 1440) await shot(cp, "recipient-corrected-1440");
  }
  // The replacement is itself replaced, then withdrawn.
  const C3 = await issue(3), after = async (o) => { const x = await correct(db, { artifact_id: C2.artifact_id, now: iso(Date.now()), ...o }); if (!x.ok) throw new Error(x.reason); await cp.reload(); await seen(cp, "This version was replaced"); return inner(cp, "#sr-root"); };
  const again = await after({ correction_id: "co_next", replacement_id: C3.artifact_id, kind: "correction", reason: "Second change" });
  ok("a replacement that was replaced too is not offered as the current one, and the one after it is not shown", /has been replaced too/.test(again) && !/Another copy replaced it|newer/i.test(again) && !again.includes("Second change") && !(await cp.content()).includes(C3.sha256), again);
  const ended = await after({ correction_id: "co_end", kind: "withdrawal", reason: "Issued in error" });
  await cp.setInputFiles("#sr-file", { name: "y.json", mimeType: "application/json", buffer: got.bytes });
  await seen(cp, "match", "#sr-result");
  ok("a replacement that was withdrawn: the page says so and does not offer it", /was withdrawn. Do not rely on either/.test(ended) && /Withdrawn/.test(await nextCopy()) && !/Another copy replaced it|newer|Issued in error/i.test(await inner(cp, "#sr-root")), await inner(cp, "#sr-root"));
  await openPanel(C1);
  await press(op, "Stop this link", panel(C1));
  await op.waitForFunction((s) => /Stopped/.test(document.querySelector(s)?.innerText || ""), panel(C1));
  await press(cp, "Download this replaced copy, JSON");
  await seen(cp, "This link does not open a report");
  ok("a stopped link closes an open page: no details stay", await cp.locator("#sr-check").isHidden() && !(await cp.content()).includes(C1.sha256));
  await rc.ctx.close();
  {
    // The replacement was issued before the copy it replaces and has a review of its own, whose approval is then withdrawn.
    const dig = "sha256:" + "cd".repeat(32), now = iso(T0), rv = await openReview(db, { book_id: BOOK, revision_digest: dig, manifest_digest: dig, author: "u-analyst", now });
    await transition(db, { review_id: rv.review_id, to: "submitted", actor: "u-analyst", now });
    await transition(db, { review_id: rv.review_id, to: "approved", actor: "u-reviewer", now });
    const older = await issue(4, rv.review_id, dig), wrong = await issue(5);
    const open = async (c) => { const p = await person(null, (await linkTo(c)).link_path, { width: 390 }); await p.page.waitForSelector("#sr-get"); return p; };
    const fixed = await linkTo(wrong), x = await correct(db, { correction_id: "co_older", artifact_id: wrong.artifact_id, replacement_id: older.artifact_id, kind: "correction", reason: "Wrong period", now: iso(Date.now()) });
    const w = await person(null, fixed.link_path, { width: 390 });
    await seen(w.page, "This version was replaced");
    const before = await inner(w.page, "#sr-root"), o = await open(older), other = await inner(o.page, "#sr-root");
    ok("a replacement issued before the copy it replaces: neither page calls a copy newer or earlier", x.ok && older.issued_at < wrong.issued_at && /Another copy replaced it/.test(before) && /Replaced another copy/.test(other) && !/newer|earlier/i.test(before + other), { before, other });
    await transition(db, { review_id: rv.review_id, to: "withdrawn", actor: "u-reviewer", now: iso(Date.now()) });
    await w.page.reload(); await seen(w.page, "This version was replaced");
    const text = await inner(w.page, "#sr-root"), state = await inner(w.page, "#sr-next");
    ok("a replacement that no link can open: the page says it is not available now, not that it is current, and gives no reason", /is not available now. Ask the sender/.test(text) && /Not available now/.test(state) && !/Current/.test(text) && !/withdrawn|for a link to it/i.test(text), text);
    ok("390 px: that page fits the width", (await H.horizontalOverflow(w.page)) <= 0);
    await o.ctx.close(); await w.ctx.close();
  }

  // ── client viewer, stranger, switching clients ────────────────────────────
  const cl = await person("u-client", `/dashboard/client-reports/?book=${BOOK}`);
  await seen(cl.page, "Issued copies", "#cr-book");
  const clText = await inner(cl.page, "#cr-root");
  ok("the client viewer sees issued copies, and no review, note, person or label", /JSON/.test(clText) && !/Internal|Approved|People|Synthetic|Start review/.test(clText), clText);
  await cl.ctx.close();
  const st = await person("u-stranger", `/dashboard/client-reports/?book=${BOOK}`);
  await seen(st.page, "Client not available");
  const text1 = await inner(st.page, "#cr-book");
  await st.page.goto(base + "/dashboard/client-reports/?book=bk_does_not_exist");
  await seen(st.page, "Client not available");
  ok("another person's client and one that does not exist look the same", text1 === await inner(st.page, "#cr-book") && !(await st.page.content()).includes(BOOK));
  await st.ctx.close();

  {
    // The second client is opened while the first one's answer is still on its way.
    await worker.fetch(new Request(ORIGIN + "/api/v2/reports/books", { method: "POST", body: '{"client_alias":"Second"}', headers: { origin: ORIGIN, cookie: cookies["u-owner"], "content-type": "application/json" } }), env, { waitUntil() {} });
    let release, held = false;
    const wait = new Promise((r) => { release = r; });
    const sw = await person("u-owner", "/dashboard/client-reports/", { gate: async (p) => { if (p.includes(`${BOOK}/members`)) { held = true; await wait; } } });
    await press(sw.page, "Synthetic <b>client</b>", "#cr-books");
    while (!held) await sw.page.waitForTimeout(20);
    await press(sw.page, "Second", "#cr-books");
    await seen(sw.page, "No reports yet", "#cr-book");
    release();
    await sw.page.waitForTimeout(300);
    const t = await inner(sw.page, "#cr-book");
    ok("switching clients drops the first client's late answer", /^Second/.test(t) && !/u-analyst|u-reviewer/.test(t), t.slice(0, 200));
    await sw.ctx.close();
  }
  // Access ends while the reviewer still has the page open.
  await press(op, "Remove Reviewer u-reviewer");
  await op.waitForFunction(() => !document.querySelector('[data-remove="u-reviewer"]'));
  await press(rp, "Withdraw approval", "#cr-review");
  await seen(rp, "no longer have access");
  ok("a removed reviewer can do nothing more", sql("SELECT state FROM pro_reviews WHERE review_id = ?", RV1.review_id)[0].state === "approved");

  // ── comparison, reminder and schedules ────────────────────────────────────
  const B = saved("u-owner");
  const pe = await person("u-owner", "/dashboard/report-periods/", { width: 390, height: 844, storage: B.rows });
  const pp = pe.page;
  await pp.waitForSelector("#rp-go");
  await pp.selectOption("#rp-a", "dr_fix0"); await pp.selectOption("#rp-b", "dr_fix0");
  await press(pp, "Compare");
  await seen(pp, "Choose two different reports");
  await pp.selectOption("#rp-b", "dr_fix1");
  await press(pp, "Compare");
  await pp.waitForSelector("#rp-trend");
  ok("an incomplete period shows no percentage and says why", /No percentage is shown/.test(await inner(pp, "#rp-trend")) && !/\d%/.test(await inner(pp, "#rp-trend")), await inner(pp, "#rp-trend"));
  const excl = await pp.locator("#rp-excl li").allInnerTexts();
  const csv = await saveFile(pp, () => press(pp, "Download CSV")), js = await saveFile(pp, () => press(pp, "Download JSON"));
  const doc = JSON.parse(js.bytes);
  ok("both files hold the same exclusions as the page", excl.length > 0 && excl.length === doc.exclusions.from.length + doc.exclusions.to.length && excl.length === (csv.bytes.toString().match(/^exclusion,/gm) || []).length && [...doc.exclusions.from, ...doc.exclusions.to].every((x) => excl.some((t) => t.startsWith(x.position_id) && t.includes(x.reason.replaceAll("_", " ")))), { excl, ex: doc.exclusions });
  ok("390 px: the comparison fits the width", (await H.horizontalOverflow(pp)) <= 0);
  await shot(pp, "compare-390");
  const wide = async (page, name) => { const v = page.viewportSize(); await page.setViewportSize({ width: 1440, height: 900 }); const over = await H.horizontalOverflow(page); await shot(page, name); await page.setViewportSize(v); return over; };
  ok("1440 px: the comparison fits the width", (await wide(pp, "compare-1440")) <= 0);
  await press(pp, "Set reminder");
  await press(pp, "Pause", "#rp-remind");
  await press(pp, "Resume", "#rp-remind");
  await pp.evaluate(() => { const k = Object.keys(localStorage).find((x) => x.startsWith("defiscoring.pro.reminder")); const r = JSON.parse(localStorage.getItem(k)); r.since = "2026-01-01T00:00:00Z"; localStorage.setItem(k, JSON.stringify(r)); });
  await pp.reload();
  await seen(pp, "is due", "#rp-due");
  await press(pp, "Skip this period");
  await pp.waitForFunction(() => document.querySelector("#rp-due").hidden);
  ok("a reminder can be paused, resumed and skipped; it stays on the device", !calls.some((c) => /reminder/.test(c.path + c.body)));
  ok("no schedule can be added before the permission", await pp.locator("#rp-add").count() === 0);
  await press(pp, "I agree", "#rp-server");
  await pp.waitForSelector("#rp-add");
  await press(pp, "Add schedule");
  await pp.waitForSelector("#rp-schedules [data-act=pause]");
  await press(pp, "Pause", "#rp-schedules");
  await pp.waitForSelector("#rp-schedules [data-act=resume]");
  await press(pp, "Resume", "#rp-schedules");
  await pp.waitForSelector("#rp-schedules [data-act=skip]");
  const zone = await pp.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), nextKey = nextPeriodOf(Date.now(), "monthly", zone).key;
  await press(pp, `Skip ${nextKey}`, "#rp-schedules");
  await seen(pp, `${nextKey} will be skipped`, "#rp-schedules");
  ok("a new schedule has missed nothing yet", /none yet/.test(await inner(pp, "#rp-schedules")) && !/Not prepared for/.test(await inner(pp, "#rp-schedules")), await inner(pp, "#rp-schedules"));
  // Two days later no run has come.
  db.db.prepare("UPDATE pro_schedules SET created_at = ?").run(iso(Date.now() - 2 * DAY));
  await pp.reload();
  await pp.waitForSelector("#rp-schedules li");
  const missed = /Not prepared for/.test(await inner(pp, "#rp-schedules"));
  await runSchedules(env, iso(Date.now())); await runSchedules(env, iso(Date.now() + 1000));
  await pp.reload();
  await pp.waitForSelector("#rp-schedules li");
  ok("a missed run is shown until the draft exists; two runs make one draft", missed && !/Not prepared for|none yet/.test(await inner(pp, "#rp-schedules")) && sql("SELECT * FROM pro_schedule_periods WHERE state = 'draft_created'").length === 1, await inner(pp, "#rp-schedules"));
  await press(pp, "Withdraw permission", "#rp-server");
  await pp.waitForSelector("#rp-consent");
  await runSchedules(env, iso(Date.now() + 40 * DAY));
  await pp.reload();
  await seen(pp, "Paused", "#rp-schedules");
  ok("a withdrawn permission pauses the schedule and keeps its record", /needs? the saved-drafts permission/.test(await inner(pp, "#rp-schedules")), await inner(pp, "#rp-schedules"));
  await press(pp, "Cancel schedule");
  await seen(pp, "Cancelled", "#rp-schedules");
  await pe.ctx.close();

  // ── repeat reviews by keyboard only (#782). Nothing in this part uses a pointer ──
  const PERSON = "u-stranger", due = periodOf(Date.now(), "monthly", "UTC");
  const inside = iso(Date.parse(due.cutoff) - 3 * DAY).replace(".000Z", "Z"), later = iso(Date.parse(due.cutoff) + 3600e3).replace(".000Z", "Z");
  const dated = (at, book = "bk_w_first") => input((x) => { x.cutoff = x.observed_at = at; x.book_id = book; for (const e of x.evidence) e.observed_at = at; for (const p of x.positions) if (p.observed_at) p.observed_at = at; });
  const ORDER = ["coverage", "summary", "loans", "methodology"];
  const S = saved(PERSON, [["Later figures", dated(later)], ["Period figures", dated(inside)]], ORDER);
  const at = (page) => page.evaluate(() => { const a = document.activeElement; return a.dataset.act ? `[data-act=${a.dataset.act}]` : a.id ? "#" + a.id : a.tagName; });
  /** Tab until the control has focus; it must be reachable and its focus visible. */
  const unseen = [];
  const tabTo = async (page, sel) => {
    for (let i = 0; i < 250; i++) {
      await page.keyboard.press("Tab");
      const f = await page.evaluate((q) => { const a = document.activeElement; if (!a?.matches(q)) return null; const c = getComputedStyle(a); return { ring: (c.outlineStyle !== "none" && parseFloat(c.outlineWidth) > 0) || c.boxShadow !== "none" }; }, sel);
      if (f) { if (!f.ring) unseen.push(sel); return; }
    }
    throw new Error(`not reachable by Tab: ${sel}`);
  };
  /** Enter on a control: then this is announced and focus is there. */
  const enter = async (page, sel, spoken, focus) => {
    if (sel) await tabTo(page, sel);
    await page.keyboard.press("Enter");
    await page.waitForFunction(([t, f]) => (!t || document.querySelector("#pro-live").textContent === t) && document.activeElement?.matches(f), [spoken, focus], { timeout: 8000 })
      .catch(async () => { throw new Error(`${sel}: expected “${spoken}” and focus on ${focus}, got “${await page.locator("#pro-live").textContent()}” and ${await at(page)}`); });
  };
  let cut = () => false, lose = () => false;
  const kb = await person(PERSON, "/dashboard/report-periods/", { width: 390, height: 844, storage: S.rows, down: (q) => cut(q), lose: (q) => lose(q) }), kp = kb.page;
  await kp.waitForSelector("#rp-consent");
  await tabTo(kp, "#rp-a");
  const first = await kp.inputValue("#rp-a");
  await kp.keyboard.press("ArrowUp");
  await tabTo(kp, "#rp-go"); await kp.keyboard.press("Enter");
  await kp.waitForSelector("#rp-out [role=alert]");
  ok("keyboard: comparing a report with itself is refused aloud, and focus stays on Compare", await kp.inputValue("#rp-a") !== first && /two different reports/.test(await inner(kp, "#rp-out")) && await at(kp) === "#rp-go");
  await kp.keyboard.press("Shift+Tab"); await kp.keyboard.press("Shift+Tab"); await kp.keyboard.press("ArrowDown");
  await enter(kp, "#rp-go", "", "#rp-res-h");
  ok("keyboard: the comparison opens and focus moves to its heading", /What changed/.test(await inner(kp, "#rp-out")));
  await enter(kp, "#rp-set", "Reminder set.", "#rp-toggle");
  await enter(kp, null, "Reminder paused.", "#rp-toggle");
  await enter(kp, null, "Reminder resumed.", "#rp-toggle");
  await enter(kp, "#rp-remove", "Reminder removed.", "#rp-set");
  await enter(kp, null, "Reminder set.", "#rp-toggle");
  await kp.evaluate(() => { const k = Object.keys(localStorage).find((x) => x.startsWith("defiscoring.pro.reminder")); const r = JSON.parse(localStorage.getItem(k)); r.since = "2026-01-01T00:00:00Z"; localStorage.setItem(k, JSON.stringify(r)); });
  await kp.reload(); await kp.waitForSelector("#rp-consent");
  await enter(kp, "#rp-skip", "This period was skipped.", "#rp-remind-h");
  ok("keyboard: the reminder is set, paused, resumed, removed and skipped, each announced with focus kept", await kp.locator("#rp-due").isHidden());

  // A template the person saved on this device (#777) is offered too; only its sections would be sent.
  {
    const st = memoryStorage(), rows = [], own = ["summary", "scenarios", "coverage", "methodology"];
    createLibrary({ storage: { getItem: (k) => st.getItem(k), setItem: (k, v) => { st.setItem(k, v); rows.push([k, v]); } }, accountId: PERSON }).saveTemplate({ name: "My <b>stress</b> view", template_id: "blank", layout: { sections: own, notes_enabled: false }, currency: "EUR" });
    const t = await person(PERSON, "/dashboard/report-periods/", { storage: rows });
    await t.page.waitForSelector("#rp-consent, #rp-tpl");
    const consent = t.page.locator("#rp-consent"); if (await consent.count()) await consent.click();
    await t.page.waitForSelector("#rp-tpl");
    const got = await t.page.$$eval("#rp-tpl option", (l) => l.map((o) => [o.value, o.textContent]).filter(([v]) => v.startsWith("layout/")));
    ok("a template saved on this device can be chosen for a schedule, by its name, with only its sections as the value", JSON.stringify(got) === JSON.stringify([[`layout/1:${own.join(",")}`, "Your template “My <b>stress</b> view”"]]), got);
    await t.page.selectOption("#rp-tpl", got[0][0]); await press(t.page, "Add schedule"); await seen(t.page, "Your own section order: Summary, Scenario", "#rp-schedules");
    const kept = sql("SELECT * FROM pro_schedules WHERE owner_user_id = ?", PERSON);
    ok("…the schedule holds that section order and neither the template's name nor its settings", kept.length === 1 && kept[0].template_id === got[0][0] && !/stress|EUR/.test(JSON.stringify(kept)), kept);
    db.db.prepare("DELETE FROM pro_schedules WHERE owner_user_id = ?").run(PERSON);
    if (await t.page.locator("#rp-revoke").count()) { await t.page.click("#rp-revoke"); await seen(t.page, "Permission withdrawn", "#pro-live, [role=status], #rp-server"); }
    await t.ctx.close();
  }

  // Failed requests: first the answer to one request is lost, then the whole connection.
  await enter(kp, "#rp-consent", "Permission given.", "#rp-server-h");
  await tabTo(kp, "#rp-scad"); await kp.keyboard.press("ArrowDown"); await kp.keyboard.press("ArrowDown"); await kp.keyboard.press("ArrowUp"); await kp.keyboard.press("ArrowUp"); await kp.keyboard.press("ArrowUp");
  await tabTo(kp, "#rp-tpl"); await kp.keyboard.press("End");
  const chosen = async () => [await kp.inputValue("#rp-scad"), await kp.inputValue("#rp-tpl")].join(" "), WANT = `weekly layout/1:${ORDER.join(",")}`;
  const mine = () => sql("SELECT schedule_id, state, template_id FROM pro_schedules WHERE owner_user_id = ?", PERSON);
  ok("keyboard: cadence and the section order of a saved report are chosen", await chosen() === WANT, await chosen());
  cut = (q) => q.method() === "POST";
  await enter(kp, "#rp-add", "", "#rp-server:has([role=alert]) #rp-add");
  ok("a failed request: the reason is announced, the choices stay and focus is back on the button", /could not be reached/.test(await inner(kp, "#rp-server [role=alert]")) && await chosen() === WANT && mine().length === 0, await chosen());
  cut = () => true;
  await enter(kp, null, "", "#rp-again");
  cut = () => false;
  await enter(kp, null, "Schedules loaded.", "#rp-server-h");
  ok("no connection at all: Try again brings the section back with the same choices", await chosen() === WANT, await chosen());
  await enter(kp, "#rp-add", "Schedule added.", "#rp-server-h");
  ok("the retry adds one schedule, with the section order and nothing else of the report", mine().length === 1 && mine()[0].template_id === `layout/1:${ORDER.join(",")}` && /Your own section order: Coverage exceptions, Summary, Loans, Methodology/.test(await inner(kp, "#rp-schedules")) && !calls.filter((c) => c.uid === PERSON && c.body).some((c) => /figures|positions|Period/.test(c.body)), mine());
  // The monthly one is used below, where the device has figures for the period.
  await tabTo(kp, "#rp-scad"); await kp.keyboard.press("ArrowDown");
  await enter(kp, "#rp-add", "Schedule added.", "#rp-server-h");
  const [weekly, monthly] = mine().map((x) => x.schedule_id), row = (sid) => `[data-id="${sid}"]`;
  cut = (q) => q.method() === "POST";
  await enter(kp, `${row(weekly)} [data-act=pause]`, "", `#rp-server:has([role=alert]) ${row(weekly)} [data-act=pause]`);
  ok("a failed pause changes nothing and focus stays on Pause", mine()[0].state === "active");
  cut = () => false;
  await enter(kp, null, "Schedule paused.", "#rp-server-h");
  await enter(kp, `${row(weekly)} [data-act=resume]`, "Schedule resumed.", "#rp-server-h");
  await enter(kp, `${row(weekly)} [data-act=skip]`, "That period will be skipped.", "#rp-server-h");
  await enter(kp, `${row(weekly)} [data-act=pause]`, "Schedule paused.", "#rp-server-h");
  await enter(kp, `${row(weekly)} [data-act=resume]`, "Schedule resumed.", "#rp-server-h");
  ok("keyboard: pause, resume and skip are announced; the skip is still there after a pause", /will be skipped/.test(await inner(kp, `#rp-schedules ${row(weekly)}`)));
  await enter(kp, `${row(weekly)} [data-act=cancel]`, "Schedule cancelled.", "#rp-server-h");
  ok("keyboard: a schedule is cancelled, the other one stays", mine().map((x) => x.state).join() === "cancelled,active" && await kp.locator(`${row(weekly)} [data-act]`).count() === 0, mine());
  // The server saves the schedule and only its answer is lost. The person presses Enter once more.
  await tabTo(kp, "#rp-scad"); await kp.keyboard.press("ArrowDown");
  lose = (q) => q.method() === "POST";
  await enter(kp, "#rp-add", "", "#rp-server:has([role=alert]) #rp-add");
  lose = () => false;
  const stored = mine().length;
  await enter(kp, null, "", "#rp-server:has([role=alert]) #rp-add");
  await seen(kp, "You already have this schedule", "#rp-server [role=alert]");
  ok("a lost answer and one more Enter: one schedule, and the page says it is already there", stored === 3 && mine().length === 3, mine());
  db.db.prepare("DELETE FROM pro_schedules WHERE owner_user_id = ? AND cadence = 'quarterly'").run(PERSON);
  ok("keyboard: every control that was used shows where focus is", unseen.length === 0, unseen);

  // ── the prepared draft opens on the member's device ───────────────────────
  await runSchedules(env, iso(Date.now()));
  // The schedule is nine months old and ran only now.
  db.db.prepare("UPDATE pro_schedules SET created_at = ?, tz = 'UTC' WHERE schedule_id = ?").run(iso(Date.now() - 280 * DAY), monthly);
  const DR = sql("SELECT draft_id FROM pro_schedule_periods WHERE schedule_id = ? AND draft_id IS NOT NULL", monthly)[0].draft_id;
  await kp.reload(); await kp.waitForSelector("#rp-schedules li");
  const list = await inner(kp, `#rp-schedules ${row(monthly)}`);
  ok("older missed periods are listed, the rest counted, with no claim about the time between", /Not prepared for (\d{4}-\d{2}, ){5}\d{4}-\d{2} and [1-4] earlier/.test(list) && /Nothing is watched in between/.test(await inner(kp, "#rp-server")), list);
  ok("390 px: the schedule with its draft fits the width", (await H.horizontalOverflow(kp)) <= 0);
  await shot(kp, "schedule-390");
  ok("1440 px: the schedule with its draft fits the width", (await wide(kp, "schedule-1440")) <= 0);
  const mark = calls.length;
  await tabTo(kp, `a[href$="${DR}"]`); await kp.keyboard.press("Enter");
  await kp.waitForSelector("#pr-freshness, #pr-doc");
  const lib = (page) => page.evaluate(() => Object.keys(localStorage).filter((k) => /:draft:/.test(k)).map((k) => JSON.parse(localStorage.getItem(k))));
  const built = (await lib(kp)).find((d) => d.id === DR);
  ok("the draft is built on the device from the period's figures, template and book, and saved as a draft",
    built?.status === "draft" && built.input.cutoff === inside && built.book_id === "bk_w_first" && built.layout.sections.join() === ORDER.join() && built.input.notes.length === 0 && built.layout.settings.period === due.key && await inner(kp, "#pr-comp-h") === `Your own layout · ${due.key}`, built && { ...built, input: built.input.cutoff });
  ok("…it says where the figures come from, takes focus, and sends or approves nothing", new RegExp(`figures of ${inside.slice(0, 10)}.*Nothing was approved or sent`).test(await inner(kp, "#pr-save-status")) && await at(kp) === "#pr-comp-h" && calls.slice(mark).every((c) => c.method === "GET") && !kp.url().includes("scheduled"), calls.slice(mark));
  ok("figures of a closed period open as a dated historical report, never as a current one", built?.input.mode === "historical" && /Historical/.test(await inner(kp, "#pro-preview .pr-mode")), await inner(kp, "#pro-preview"));
  ok("390 px: the opened draft fits the width", (await H.horizontalOverflow(kp)) <= 0);
  await shot(kp, "scheduled-draft-390");
  const link = `/dashboard/reports/?scheduled=${DR}`;
  await kp.goto(base + link); await seen(kp, "as you last saved it", "#pr-save-status");
  ok("opening it again gives the same saved report, not a second one", (await lib(kp)).length === 3);

  const none = await person(PERSON, link, { width: 320, height: 568 });
  await seen(none.page, `No figures for ${due.key} on this device`);
  ok("a device without figures says so, makes nothing up and offers the way on", await at(none.page) === "#pr-sch-h" && (await lib(none.page)).length === 0 && await none.page.locator("#pr-comp-h").count() === 0 && await none.page.getByRole("link", { name: "Start a report from your portfolio today" }).count() === 1 && (await H.horizontalOverflow(none.page)) <= 0);
  await shot(none.page, "scheduled-no-figures-320");
  await none.ctx.close();
  const other = await person(PERSON, link, { storage: saved(PERSON, [["Later figures", dated(later)]]).rows });
  await seen(other.page, `No figures for ${due.key}`);
  await tabTo(other.page, "[data-figures]"); await other.page.keyboard.press("Enter");
  await seen(other.page, "Built on this device", "#pr-save-status");
  ok("figures of another date are used only when chosen, and the report carries that date", await inner(other.page, "#pr-comp-h") === `Your own layout · ${later.slice(0, 10)}`, await inner(other.page, "#pr-comp-h"));
  await other.ctx.close();
  const two = await person(PERSON, link, { storage: saved(PERSON, [["One", dated(inside)], ["Two", dated(inside, "bk_w_second")]]).rows });
  await seen(two.page, "more than one book");
  ok("two books in the period: the person chooses", await two.page.locator("[data-figures]").count() === 2 && (await lib(two.page)).length === 2);
  await two.ctx.close();
  // The hand-over of a sample page's own button, then the draft: a sample is never the member's figures. The sample
  // pages open with pro_shell only (test/pro-shell.cjs presses the button there), so the hand-over is made here,
  // on a page that never reads it: the reports page clears it when it starts, which can be after this.
  const { attachmentHandoff } = await load("assets/js/pro/attachments.js");
  const { INBOX_BOOK } = await load("assets/js/pro/screen-samples.js");
  const demo = await person(PERSON, "/pricing/");
  await demo.page.evaluate((h) => sessionStorage.setItem("defiscoring.pro.handoff", JSON.stringify(h)), attachmentHandoff({ source: "inbox", route: "/dashboard/inbox/#cases", book_id: INBOX_BOOK.book_id, cutoff: INBOX_BOOK.cutoff, attachments: [] }));
  await demo.page.goto(base + "/dashboard/reports/?from=inbox&template=personal_risk_review");
  await demo.page.locator("#pr-preview-btn").click(); await demo.page.locator("#pr-save").click();
  await seen(demo.page, "Saved on this device", "#pr-save-status");
  // The sample has a fixed date; it is put inside the period that the draft is for.
  await demo.page.evaluate((when) => { const k = Object.keys(localStorage).find((x) => /:draft:/.test(x)), d = JSON.parse(localStorage.getItem(k)); d.input.cutoff = when; localStorage.setItem(k, JSON.stringify(d)); }, inside);
  const kept = await lib(demo.page);
  await demo.page.goto(base + link); await seen(demo.page, `No figures for ${due.key} on this device`);
  ok("a saved sample is not used and not offered as the member's figures", kept.length === 1 && kept[0].input.book_id === "bk_sample" && await demo.page.locator("[data-figures], #pr-comp-h").count() === 0 && (await lib(demo.page)).length === 1, kept.map((d) => d.input.book_id));
  await demo.ctx.close();
  const first1 = iso(Date.parse(periodOf(Date.parse(due.cutoff) - 1, "monthly", "UTC").cutoff) + 1000).replace(".000Z", "Z");
  const soon = await person(PERSON, link, { storage: saved(PERSON, [["First day", dated(first1)]]).rows });
  await seen(soon.page, `Your figures for ${due.key} are early`);
  ok("figures from the start of the period are not used without asking", /from (27|28|29|30) days before the period closed/.test(await inner(soon.page, "#pr-scheduled")) && (await lib(soon.page)).length === 1 && await at(soon.page) === "#pr-sch-h", await inner(soon.page, "#pr-scheduled"));
  await tabTo(soon.page, "[data-figures]"); await soon.page.keyboard.press("Enter");
  await seen(soon.page, "Built on this device", "#pr-save-status");
  ok("…and once chosen, the report says how early they are", new RegExp(`figures of ${first1.slice(0, 10)}, (27|28|29|30) days before the period closed`).test(await inner(soon.page, "#pr-save-status")), await inner(soon.page, "#pr-save-status"));
  await soon.ctx.close();

  // The answer comes late, after the person has started another report and is typing in it.
  const slow = async (o) => { let go; const wait = new Promise((r) => (go = r)); return { ...(await person(PERSON, link, { ...o, gate: async (x) => { if (x.includes("/drafts/")) await wait; } })), go }; };
  for (const width of [390, 1440]) {
    const s = await slow({ width, storage: S.rows }), q = s.page;
    await q.locator('[data-template="lending_stress"]').click();
    await q.fill("#pr-name", "My work"); await q.locator("#pr-title").focus(); await q.keyboard.type("abc");
    s.go(); await seen(q, `Your draft for ${due.key} is ready to open`);
    await q.keyboard.type("def");
    ok(`${width} px, a late answer: the open report, its text and focus stay`, await inner(q, "#pr-comp-h") === "My work" && await q.inputValue("#pr-title") === "abcdef" && await at(q) === "#pr-title" && !(await lib(q)).some((d) => d.id === DR) && (await H.horizontalOverflow(q)) <= 0, await at(q));
    await q.locator("#pr-sch-open").click();
    ok(`${width} px: the draft does not replace unsaved work`, await inner(q, "#pr-comp-h") === "My work" && await at(q) === "#pr-save" && !(await lib(q)).some((d) => d.id === DR), await at(q));
    await q.keyboard.press("Enter"); await seen(q, "Saved on this device", "#pr-save-status");
    await q.locator("#pr-sch-open").click(); await seen(q, "Built on this device", "#pr-save-status");
    const both = await lib(q), work = both.find((d) => d.name === "My work"), sch = both.find((d) => d.id === DR);
    ok(`${width} px: after saving, the draft opens and neither report has the other's title`, work?.layout.settings.title === "abcdef" && !!sch && !sch.layout.settings.title && await q.inputValue("#pr-title") === "", { work: work?.layout, sch: sch?.layout });
    await s.ctx.close();
  }
  {
    const s = await slow({ storage: S.rows }), q = s.page;
    await q.locator('[data-template="lending_stress"]').click(); await q.fill("#pr-title", "Kept"); await q.locator("#pr-close").click();
    await q.waitForSelector("#pr-unsaved");
    s.go(); await q.locator("#pr-sch-open").click();
    ok("a late answer does not drop a report that waits as unsaved", await q.locator("#pr-unsaved").count() === 1 && await at(q) === "#pr-continue" && await q.locator("#pr-comp-h").count() === 0);
    await s.ctx.close();
  }
  for (const [what, o, text] of [["no figures", {}, null], ["an error", { env: { ...env, PRO_REPORT_FLAGS: JSON.stringify({ ...FLAGS, report_sync: false }) } }, "This draft did not open"]]) {
    const s = await slow(o), q = s.page;
    await q.locator("#pr-search").focus(); await q.keyboard.type("abc");
    s.go(); await seen(q, text || "is ready to open", "#pr-scheduled"); await q.keyboard.type("def");
    ok(`a late answer with ${what} leaves typing alone`, (await q.inputValue("#pr-search")).length === 6 && await at(q) === "#pr-search", await q.inputValue("#pr-search"));
    await s.ctx.close();
  }
  // Only the API makes a schedule for a client; the server's answer for one is used here as it is.
  const forClient = await person(PERSON, "/dashboard/reports/", { storage: S.rows });
  await forClient.page.route("**/api/v2/reports/drafts/*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ draft: { draft_id: "dr_client", period_key: due.key, cutoff: due.cutoff, book_id: BOOK, cadence: "monthly", tz: "UTC", template_id: "blank" } }) }));
  await forClient.page.goto(base + "/dashboard/reports/?scheduled=dr_client");
  await seen(forClient.page, "This draft is for a client");
  ok("a client's draft says why it cannot be built, and does not send the person to another device", !/open the draft there/.test(await inner(forClient.page, "#pr-scheduled")) && await forClient.page.locator("[data-figures], #pr-comp-h").count() === 0, await inner(forClient.page, "#pr-scheduled"));
  await forClient.ctx.close();
  const alien = await person("u-owner", link, { storage: B.rows });
  await seen(alien.page, "This draft did not open");
  ok("another person's draft does not open, and nothing is saved", /not found, or you no longer have access/.test(await inner(alien.page, "#pr-scheduled")) && !(await lib(alien.page)).some((d) => d.id === DR) && await alien.page.locator("#pr-comp-h").count() === 0);
  await alien.ctx.close();
  let gone = true;
  const lost = await person(PERSON, link, { storage: S.rows, down: (q) => gone && q.url().includes("/drafts/") });
  await seen(lost.page, "could not be reached");
  gone = false;
  await tabTo(lost.page, "#pr-sch-again"); await lost.page.keyboard.press("Enter");
  await seen(lost.page, "Built on this device", "#pr-save-status");
  ok("no connection: the page says so, and Try again opens the draft", await inner(lost.page, "#pr-comp-h") === `Your own layout · ${due.key}`);
  await lost.ctx.close();
  db.db.prepare("UPDATE subscriptions SET tier = 'free' WHERE user_id = ?").run(PERSON);
  await kp.goto(base + link); await seen(kp, "This needs a Pro plan", "#pr-scheduled");
  const free = await kp.locator("#pr-comp-h").count();
  db.db.prepare("UPDATE subscriptions SET tier = 'pro' WHERE user_id = ?").run(PERSON);
  await kp.goto(base + "/dashboard/report-periods/"); await enter(kp, "#rp-revoke", "Permission withdrawn. Schedules pause at the next run.", "#rp-server-h");
  await kp.goto(base + link); await seen(kp, "This draft did not open");
  ok("after a downgrade or a withdrawn permission the draft does not open, although this device holds a copy", free === 0 && /permission first/.test(await inner(kp, "#pr-scheduled")) && await kp.locator("#pr-comp-h").count() === 0);
  ok("no page error while scheduling and opening drafts", kb.errors.length === 0, kb.errors);
  await kb.ctx.close();

  // ── widths, zoom and names ────────────────────────────────────────────────
  for (const [url, width] of [[`/dashboard/client-reports/?book=${BOOK}`, 320], [`/dashboard/client-reports/?book=${BOOK}`, 1440], ["/dashboard/report-periods/", 320], ["/dashboard/report-periods/", 1440], ["/trust/shared-report/", 320], ["/trust/shared-report/", 1440]]) {
    const w = await person("u-owner", url, { width, storage: B.rows });
    await w.page.waitForSelector(url.includes("client") ? "#cr-book-h" : url.includes("periods") ? "#rp-add, #rp-consent" : "#sr-retry");
    await w.page.addStyleTag({ content: width === 320 ? "/* */" : "html{font-size:200%}" });
    const facts = await w.page.evaluate(() => ({
      unnamed: [...document.querySelectorAll(".pw input:not([type=radio]):not([type=checkbox]),.pw select")].filter((x) => !x.labels?.length).map((x) => x.id),
      small: [...document.querySelectorAll(".pw button,.pw summary")].filter((x) => x.getClientRects().length && x.getBoundingClientRect().height < 24).map((x) => x.textContent),
      ids: [...document.querySelectorAll(".pw [id]")].map((x) => x.id).filter((x, i, a) => a.indexOf(x) !== i),
    }));
    ok(`${url.split("?")[0]} at ${width}${width === 320 ? "" : " with 200% text"}: fits, fields named, no repeated ids`, (await H.horizontalOverflow(w.page)) <= 0 && !facts.unnamed.length && !facts.small.length && !facts.ids.length, facts);
    await shot(w.page, `${url.split("/")[2]}-${width}`);
    ok(`${url.split("?")[0]} at ${width}: no page error`, w.errors.length === 0, w.errors);
    await w.ctx.close();
  }
  ok("no page error in any journey", [owner, an, re, pe, rc].every((s) => s.errors.length === 0));
  await browser.close(); server.close();
  console.log(`\nclient-reports: ${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.log(`  FAIL  stopped: ${e.message.slice(0, 900)}\n${e.stack.split("\n").filter((l) => /client-reports/.test(l)).slice(0, 2).join("\n")}`); process.exit(1); });
