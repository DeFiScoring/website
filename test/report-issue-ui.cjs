#!/usr/bin/env node
// Report an Issue in a real Chromium at 1280px, 390px and 320px, keyboard only:
// what a reader is told when a report is filed, refused or gets no answer, and
// that the text is never lost. /api/* is stubbed with the answers the Worker
// gives (worker/handlers/report-issue.js and the rate limit in worker/index.js).
//
//   node test/report-issue-ui.cjs     (after npm run build)
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
H.requireBuilt("dashboard/report-issue/index.html");
const T = H.counter(), ok = T.check;
const PAGE = "/dashboard/report-issue/", ADDR = "0x" + "11".repeat(20);
// Nothing a reader sees names a setting, a code, a status or a server part.
const INTERNAL = /GITHUB|TOKEN|Worker|_error|too_long|Failed to fetch|HTTP|\b[45]\d\d\b/;
const FILED = [200, { success: true, issueNumber: 7, issueUrl: "https://github.com/example-owner/example-repo/issues/7" }];

(async () => {
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  // from: the page the reader comes from. answer: [status, body, headers], "drop", or a function.
  const open = async ({ width = 1280, from = null, answer = FILED } = {}) => {
    const state = { answer, sent: [] };
    const x = await H.newPage(browser, base, { width, height: 844, api: async (u, r) => {
      if (u.pathname !== "/api/report-issue") return r.fulfill({ status: 401, contentType: "application/json", body: '{"success":false,"error":"unauthenticated"}' });
      state.sent.push(r.request().postDataJSON());
      const a = typeof state.answer === "function" ? await state.answer() : state.answer;
      if (a === "drop") return r.abort();
      return r.fulfill({ status: a[0], contentType: "application/json", headers: a[2] || {}, body: typeof a[1] === "string" ? a[1] : JSON.stringify(a[1]) });
    } });
    await x.page.addInitScript(() => localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'));
    if (from) {
      await x.page.goto(base + from);
      await Promise.all([x.page.waitForURL((u) => u.pathname === PAGE), x.page.evaluate((p) => { const a = document.createElement("a"); a.href = p; document.body.append(a); a.click(); }, PAGE)]);
    } else await x.page.goto(base + PAGE);
    await x.page.waitForFunction(() => document.getElementById("issue-title-count").textContent);
    return Object.assign(x, { state });
  };
  const fill = async (page, title = "Score does not update", text = "It stays the same.") => { await page.fill("#issue-title", title); await page.fill("#issue-description", text); };
  const send = async (page) => { await page.focus("#report-button"); await page.keyboard.press("Enter"); };
  const said = async (page, sel) => { await page.waitForFunction((s) => document.querySelector(s).textContent.trim(), sel, { timeout: 5000 }).catch(() => {}); return page.textContent(sel); };
  const active = (page) => page.evaluate(() => document.activeElement.id);
  const text = (page) => page.$$eval("#issue-title, #issue-description", (l) => l.map((e) => e.value).join("|"));

  try {
    for (const width of [1280, 390, 320]) {
      const at = (s) => `${width}px ${s}`;
      const { ctx, page, errors, state } = await open({ width, from: "/dashboard/score/?wallet=" + ADDR });
      ok(at("the page before is shown as a path, ticked, and without the query string"), await page.textContent("#issue-page-path") === "/dashboard/score/" && await page.isChecked("#issue-page") && await page.isVisible("#issue-page") && await page.isHidden("#issue-page-unknown"));
      await fill(page);
      let release; state.answer = () => new Promise((r) => { release = () => r(FILED); });
      await send(page);
      await page.waitForFunction(() => document.getElementById("report-button").getAttribute("aria-disabled") === "true");
      ok(at("while sending the button keeps the focus and a second press sends nothing"), await active(page) === "report-button" && await page.$eval("#report-button", (b) => !b.disabled) && (await page.keyboard.press("Enter"), state.sent.length === 1), state.sent.length);
      release();
      await page.waitForSelector("#report-result[data-done]");
      const done = await page.textContent("#report-result");
      ok(at("filed: thanked with the number, said to be public, linked, the form empty, the focus kept"), /Your report is filed as number 7\. It is public\./.test(done) && await page.getAttribute("#report-result a", "href") === FILED[1].issueUrl && await text(page) === "|" && await active(page) === "report-button" && await page.getAttribute("#report-result", "role") === "status", done);
      ok(at("sent: the text, the type and the path only"), JSON.stringify(state.sent[0]) === JSON.stringify({ title: "Score does not update", body: "It stays the same.", labels: ["user-report", "bug"], page: "/dashboard/score/" }), state.sent[0]);
      ok(at("no sideways scroll, the button is 44px high, no page error"), await H.horizontalOverflow(page) <= 0 && await page.$eval("#report-button", (b) => b.getBoundingClientRect().height >= 44) && !errors.length, errors);

      // Every way it can fail.
      const secret = "GITHUB_TOKEN is missing on the Worker";
      const CASES = [
        ["not set up", [503, { success: false, error: secret }], /cannot be filed at the moment, and this one was not/],
        ["GitHub refuses", [502, { success: false, error: "github_error", status: 422 }], /cannot be filed at the moment, and this one was not/],
        ["GitHub fails halfway", [502, { success: false, error: "github_error", status: 504 }], /we don't know whether your report was filed/],
        ["no answer", "drop", /we don't know whether your report was filed/],
        ["an answer that is no answer", [200, "<html>"], /we don't know whether your report was filed/],
        ["a gateway page", [502, "<html>"], /we don't know whether your report was filed/],
        ["refused", [403, { success: false, error: "sanctioned_address" }], /not accepted, so it was not filed.*names a wallet address/],
        ["too many, a minute", [429, { success: false, error: "Rate limit exceeded. Try again shortly." }, { "retry-after": "60" }], /was not filed.*Try again in about a minute\./],
        ["too many, an hour", [429, { success: false }, { "retry-after": "3600" }], /Try again in about an hour\./],
        ["too many, 20 minutes", [429, { success: false }, { "retry-after": "1200" }], /Try again in about 20 minutes\./],
        ["too many, no time given", [429, { success: false }], /Try again later\./],
      ];
      for (const [name, answer, want] of CASES) {
        state.answer = answer;
        await fill(page, "T " + name, "Body " + name);
        await send(page);
        const t = await said(page, "#report-failed");
        ok(at(`${name}: told in words, the text kept, the focus on the button`), want.test(t) && /Your text is still in the form\./.test(t) && !INTERNAL.test(t) && await text(page) === `T ${name}|Body ${name}` && await active(page) === "report-button" && !(await page.textContent("#report-result")), t);
      }
      state.answer = FILED; await send(page); await page.waitForSelector("#report-result[data-done]");
      ok(at("filed after a failure: the failure is gone"), await page.textContent("#report-failed") === "");
      await ctx.close();
    }

    const { ctx, page, state } = await open();
    ok("opened directly: says that the page is not known, and sends none", await page.isVisible("#issue-page-unknown") && await page.isHidden("#issue-page"));
    await send(page);
    ok("empty: both fields say what is missing, the first has the focus, nothing is sent", await page.textContent("#issue-title-error") === "Enter a title." && await page.textContent("#issue-description-error") === "Enter a description." && await active(page) === "issue-title" && !state.sent.length);
    await fill(page, "x".repeat(200), "y".repeat(8312));
    ok("pasted text is never cut, and how much is too long is said before sending", (await text(page)).length === 200 + 1 + 8312 && await page.textContent("#issue-description-count") === "312 characters too long" && /Description: 312 characters too long/.test(await page.textContent("#issue-count-said")) && await page.textContent("#issue-title-count") === "200 of 200 characters");
    await send(page);
    ok("too long: told at the field, which has the focus; nothing is sent", /312 characters too long\. The most is 8,000\./.test(await page.textContent("#issue-description-error")) && await active(page) === "issue-description" && await page.getAttribute("#issue-description", "aria-invalid") === "true" && !state.sent.length);
    await page.fill("#issue-description", "y".repeat(7990));
    ok("shortened: the error goes, and little room left is said once", await page.textContent("#issue-description-error") === "" && !(await page.getAttribute("#issue-description", "aria-invalid")) && await page.textContent("#issue-count-said") === "Description: 10 characters left.");
    await send(page); await page.waitForSelector("#report-result[data-done]");
    ok("what is only read out is not shown", await page.$eval("#issue-count-said", (e) => e.getBoundingClientRect().height <= 1));
    ok("exactly within the limits is sent", state.sent.length === 1 && state.sent[0].page === "" && state.sent[0].body.length === 7990);
    for (const [code, field] of [["title_too_long", "issue-title"], ["body_too_long", "issue-description"]]) {
      state.answer = [400, { success: false, error: code }]; await fill(page); await send(page);
      const t = await said(page, `#${field}-error`);
      ok(`the server finds a field too long (${code}): told at that field, with the focus`, /This is too long/.test(t) && !INTERNAL.test(t) && await active(page) === field && !(await page.textContent("#report-result")), t);
    }
    state.answer = [200, { success: true, issueNumber: 8, issueUrl: "javascript:alert(1)" }];
    await fill(page); await send(page); await page.waitForSelector("#report-result[data-done]");
    ok("an address that is not GitHub's is not linked", !(await page.$("#report-result a")) && /number 8/.test(await page.textContent("#report-result")));
    ok("without a support address no address is offered", !(await page.$("#report-mail")) && !(await page.content()).includes('href="mailto:'));
    await ctx.close();

    const left = await open({ from: "/dashboard/score/" });
    await left.page.uncheck("#issue-page"); await fill(left.page); await send(left.page); await left.page.waitForSelector("#report-result[data-done]");
    ok("unticked: the page is not sent", left.state.sent[0].page === "");
    await left.ctx.close();
  } finally { server.close(); }

  // The same page in a build whose configuration names a support address.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "report-mail-"));
  try {
    fs.writeFileSync(path.join(tmp, "mail.yml"), 'support_email: "help@example.test"\n');
    execFileSync(process.execPath, [path.join(__dirname, "../scripts/build-site.mjs"), "--target", "worker", "--config", "_config.yml," + path.join(tmp, "mail.yml"), "--out", path.join(tmp, "site"), "--force-out"], { cwd: path.join(__dirname, ".."), stdio: "ignore" });
    const html = fs.readFileSync(path.join(tmp, "site", PAGE, "index.html"), "utf8");
    const x = await H.newPage(browser, "http://site.test", { width: 390, api: (u, r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"success":false}' }) });
    await x.page.route("http://site.test" + PAGE, (r) => r.fulfill({ status: 200, contentType: "text/html", body: html }));
    await x.page.route("http://site.test/assets/js/report-issue.js*", (r) => r.fulfill({ status: 200, contentType: "text/javascript", body: fs.readFileSync(path.join(tmp, "site/assets/js/report-issue.js"), "utf8") }));
    await x.page.route(/site\.test\/(?!dashboard|api|assets\/js\/report)/, (r) => r.abort());
    await x.page.goto("http://site.test" + PAGE);
    ok("with a support address: not offered before anything has failed", !(await x.page.innerText("body")).includes("help@example.test"));
    await fill(x.page); await send(x.page);
    const t = await said(x.page, "#report-failed");
    ok("with a support address: offered as a mail link where filing failed", /You can also write to help@example\.test\./.test(t) && await x.page.getAttribute("#report-failed a", "href") === "mailto:help@example.test", t);
    await x.ctx.close();
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); await browser.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
