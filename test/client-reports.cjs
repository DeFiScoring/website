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
  const { runSchedules } = await load("worker/handlers/reports-v2.js");
  const { buildRevision } = await load("assets/js/pro/revision.js");
  const { createLibrary, memoryStorage } = await load("assets/js/pro/library.js");
  const { SAMPLE_INPUT } = await load("assets/js/pro/sample.js");
  const { nextPeriodOf } = await load("assets/js/pro/periods.js");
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
  /** o.env replaces settings, o.gate(path) may delay an answer, o.down answers nothing. */
  async function person(uid, url, o = {}) {
    const api = async (u, route) => {
      const q = route.request(), h = await q.allHeaders(), body = q.postData();
      calls.push({ uid, method: q.method(), path: u.pathname + u.search, body, auth: h.authorization });
      if (o.down?.()) return route.abort();
      const res = await worker.fetch(new Request(ORIGIN + u.pathname + u.search, { method: q.method(), body: body ?? undefined, headers: { ...(q.method() !== "GET" && { origin: ORIGIN }), ...(uid && { cookie: cookies[uid] }), ...(h.authorization && { authorization: h.authorization }), ...(body && { "content-type": "application/json" }) } }), { ...env, ...o.env }, { waitUntil() {}, passThroughOnException() {} });
      const buf = Buffer.from(await res.arrayBuffer());
      await o.gate?.(u.pathname);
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
  const saved = (uid, list = [["December review", input()], ["January review", input(change)]]) => {
    const st = memoryStorage(), keys = new Map();
    const lib = createLibrary({ storage: { getItem: (k) => st.getItem(k), setItem: (k, v) => { st.setItem(k, v); keys.set(k, v); }, removeItem: (k) => st.removeItem(k) }, accountId: uid });
    const out = list.map(([name, x], i) => {
      const r = buildRevision(x);
      if (!r.ok) throw new Error(r.error);
      lib.save({ id: `dr_fix${i}`, name, input: x, layout: { sections: x.sections || r.revision.sections }, scenarios: [], scope: { cutoff: x.cutoff, subjects: [] }, status: "previewed", revision_digest: r.revision.digest });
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
  const issue = async (n) => {
    const j = await createIssueJob(db, { org_id: "u-owner", idempotency_key: `job-000${n}`, book_id: BOOK, review_id: RV1.review_id, revision_digest: A.revisions[0].digest, formats: ["json"], archive: true, now: iso(T0 + n * 1000) });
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
  // The stored object was changed behind the server.
  const key = C1.object_key, real = objects.get(key);
  objects.set(key, new TextEncoder().encode("tampered"));
  await press(cp, "Download JSON");
  await seen(cp, "nothing was downloaded");
  objects.set(key, real);
  ok("a damaged stored file is not handed over", true);

  // ── correction, then stop the link ────────────────────────────────────────
  await op.getByText("Correct or withdraw this copy").first().click();
  await op.selectOption(`${panel(C1)} #cr-kind`, C2.artifact_id);
  await op.fill(`${panel(C1)} #cr-why`, "Price source corrected");
  await press(op, "Confirm", panel(C1));
  await seen(op, "The copy is marked as replaced");
  ok("a correction counts the link holders to tell and does not claim a recall", /1 link holder still to tell/.test(await inner(op, "#cr-book-msg")) && /cannot be recalled/.test(await inner(op, "#cr-book-msg")));
  await cp.reload();
  await seen(cp, "This version was replaced");
  ok("the recipient sees the original date, the reason and that a newer copy exists", /Price source corrected/.test(await inner(cp, "#sr-history")) && /Issued/.test(await inner(cp, "#sr-history")) && /newer copy/i.test(await inner(cp, "#sr-status")));
  await openPanel(C1);
  await press(op, "Stop this link", panel(C1));
  await op.waitForFunction((s) => /Stopped/.test(document.querySelector(s)?.innerText || ""), panel(C1));
  await press(cp, "Download JSON");
  await seen(cp, "This link does not open a report");
  ok("a stopped link closes an open page: no details stay", await cp.locator("#sr-check").isHidden() && !(await cp.content()).includes(C1.sha256));
  await rc.ctx.close();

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
