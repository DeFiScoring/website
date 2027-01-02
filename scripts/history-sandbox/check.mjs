// The walk-through in Chromium at 320 and 1,440 px (#1883), under the site's own
// response policy. By keyboard where a person would use one.
//   node scripts/history-sandbox/check.mjs               the page as built now
//   SITE_DIR=<build> node scripts/history-sandbox/check.mjs   a site build with history_sandbox on
// --shots <dir> saves a picture per width.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { chromium } from "playwright";
import { findCredentials } from "../../worker/lib/dev-keys.js";
import { SECURITY_HEADERS } from "../../worker/lib/edge-headers.js";
import { historySandboxFiles } from "./page.mjs";

const NAMES = ["index.html", "sandbox.css", "sandbox.js"], TYPE = { html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8" };
const files = new Map(process.env.SITE_DIR ? await Promise.all(NAMES.map(async (n) => [n, await readFile(path.join(process.env.SITE_DIR, "developers", "chain-history", n), "utf8")])) : (await historySandboxFiles()).map(([n, , b]) => [n, b]));
const server = createServer((q, r) => {
  const n = /^\/developers\/chain-history\/(.*)$/.exec(q.url)?.[1] || "index.html";
  if (!files.has(n)) { r.writeHead(404); r.end(); return; }
  r.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": TYPE[n.split(".").pop()] }); r.end(files.get(n));
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const url = `http://127.0.0.1:${server.address().port}/developers/chain-history/`, axe = await readFile(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
let browser;
try {
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  for (const width of [320, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, acceptDownloads: true }), asked = [], said = [];
    page.on("console", (m) => said.push(m.text())); page.on("pageerror", (e) => said.push("error " + e.message));
    await page.route("**/*", (r) => { asked.push(r.request().url()); return r.request().url().startsWith(url) ? r.continue() : r.abort(); });
    await page.goto(url);
    const text = (id) => page.locator("#" + id).innerText(), says = (id, re) => page.waitForFunction(([i, r]) => new RegExp(r).test(document.getElementById(i).textContent), [id, re.source]);
    const focus = () => page.evaluate(() => document.activeElement.id), fits = async (what) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px ${what}: no sideways scroll`);
    const button = (name) => page.getByRole("button", { name, exact: true }), pick = (name, value) => page.getByLabel(name, { exact: true }).selectOption(value);
    const clean = async (what) => { await page.evaluate(axe); const { violations } = await page.evaluate(() => window.axe.run(document)); assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes[0].target}`), [], `${width}px axe, ${what}`); };
    const send = async (re, by = "click") => { await page.evaluate(() => { document.getElementById("result").textContent = ""; }); if (by === "click") await button("Send sample request").click(); else { await page.locator("#send").focus(); await page.keyboard.press("Enter"); } await says("result", re); return text("receipt"); };
    await clean("at the start"); await fits("at the start");

    // Every control has a name of its own, and a target that a finger can hit.
    const controls = await page.$$eval("button, select, input:not([type=checkbox]), label:has(input[type=checkbox]), summary", (l) => l.filter((e) => e.getClientRects().length).map((e) => [e.id || e.textContent, e.getBoundingClientRect().height]));
    assert.deepEqual(controls.filter(([, h]) => h < 43.9), [], `${width}px target size`);

    // Coverage: the real networks are blocked, a gap and an old measurement say so.
    assert.equal((await text("real")).match(/blocked/g).length, 5);
    assert.match(await text("facts"), /Source\s+contracted provider \(sample\)[\s\S]*\(sample\)[\s\S]*\(sample\)/); assert.match(await text("real"), /rights record on \d{4}-\d\d-\d\d/);
    assert.match(await text("methods"), /Missing 500 to 599: not loaded/);
    await page.getByLabel("Show an old measurement").check(); await says("methods", /\(stale\)/);
    await pick("Sample network", "10"); await says("methods", /nothing measured, so nothing is served/);
    await pick("Sample network", "8453"); await says("methods", /Missing [\d to]+: stored, but no second source has checked it/);
    for (const o of await page.locator("#network option").all()) { const before = await text("facts"); await pick("Sample network", await o.getAttribute("value")); await page.waitForTimeout(50); assert.doesNotMatch((await text("methods")) + (await text("facts")), /undefined|null|NaN/, before); }
    await pick("Sample network", "1"); await says("methods", /Missing 500 to 599/);

    // Cost.
    await pick("Kind of read", "transfers"); await page.getByLabel("Number of answers").fill("20"); await says("cost", /Example: 100 credits for 20 answers, 5 credits each/);
    await page.getByLabel("Number of answers").fill(""); await says("cost", /Enter a whole number/);

    // Without a key, then a key by keyboard: cancel, then confirm.
    assert.match(await send(/Refused \(HTTP 401.*Nobody could confirm/), /not confirmed/);
    await page.locator("#key-create").focus(); await page.keyboard.press("Enter"); assert.equal(await focus(), "key-ask");
    await page.keyboard.press("Tab"); await page.keyboard.press("Tab"); await page.keyboard.press("Enter"); await says("key-status", /No key was made/); assert.equal(await focus(), "key-create");
    await page.keyboard.press("Enter"); await page.keyboard.press("Tab"); await page.keyboard.press("Enter"); await says("key-status", /Key made/); assert.equal(await focus(), "hide-key");
    const key = await text("secret"); assert.equal(findCredentials(key).length, 1); await fits("with the key shown");
    await page.keyboard.press("Enter"); assert.equal(findCredentials(await page.content()).length, 0, "the key is gone from the page"); assert.equal(await focus(), "use-key");

    // First request, receipt, reversal.
    assert.match(await send(/Answered \(HTTP 200\)/, "keyboard"), /1 credit, charged/); assert.equal(await focus(), "send");
    const first = await page.locator("#request-id").inputValue();
    await button("Have support reverse this charge").click(); await says("result", /given back/); assert.match(await text("receipt"), /given back in full/); assert.equal(await focus(), "result");
    await page.getByText("Show the answer").click(); await fits("with an answer");
    await page.getByLabel("Repeat with the last Idempotency-Key").check(); await send(/repeat_ended|idempotency_conflict/);
    await page.getByLabel("Repeat with the last Idempotency-Key").uncheck(); await pick("Request", "balance"); await send(/Answered/); await pick("Request", "transfers");
    await page.getByLabel("Repeat with the last Idempotency-Key").check(); assert.match(await send(/idempotency_conflict.*You paid for this Idempotency-Key before/), /paid before/); await page.getByLabel("Repeat with the last Idempotency-Key").uncheck();
    await pick("Request", "gap"); assert.match(await send(/history_unavailable.*names the missing blocks.*pay nothing/), /nothing/);
    await pick("Request", "receipt"); await pick("What goes wrong", "conflict"); await send(/inconsistent_source.*pay nothing/); await pick("What goes wrong", "");
    for (const l of ["js", "python"]) { await pick("Language", l); assert.match(await text("code"), /HISTORY_KEY/); } await fits("with Python");

    // Every example does in the browser what it does in Node (test/history-account.mjs).
    for (const [id, re] of Object.entries({ absent: /Answered.*does not exist/, transfers: /Answered/, logs: /Answered/, balance: /Answered/, latest: /unsupported_block_tag/, future: /height_not_final/, receipt: /Answered \(HTTP 200\)\.$/ })) { await pick("Request", id); await send(re); }

    // Alert, hard stop, and back.
    await pick("Limit for", "prj_app"); await page.getByLabel("Credits per month").fill("18"); await button("Set limit").click(); await says("budget-status", /App is now 18/);
    await send(/Answered/); await says("alerts", /App has used 50%/); await send(/Answered/); await says("limits", /App: 18 of 18 credits used this month, stopped/);
    await send(/spend_limit_reached.*pay nothing/); await page.getByLabel("Credits per month").fill("50"); await button("Set limit").click();
    await page.getByLabel("Alert at these shares").fill("80, 20"); await button("Set alerts").click(); await says("budget-status", /rising order/);

    // Statement, CSV, lookup.
    await button("Show this month").click(); await says("statement-status", /Charged: 19\. Given back: 1\. Left: 482 credits/); await fits("with a statement");
    const [file] = await Promise.all([page.waitForEvent("download"), button("Download CSV").click()]), csv = await readFile(await file.path(), "utf8");
    assert.match(csv, /charge_reversed/); assert.equal(findCredentials(csv).length, 0); assert.match(csv.trimEnd().split("\r\n").at(-1), /balance_so_far.*,482,/);
    await page.getByLabel("Request ID", { exact: true }).fill(first); await button("Look up").click(); await says("found", /given back in full/);
    await page.getByLabel("Request ID", { exact: true }).fill("req_0"); await button("Look up").click(); await says("lookup-status", /Not found/); assert.equal(await text("found"), ""); assert.match(await text("left"), /^482 credits left\.$/);
    await clean("in use"); if (shots) await page.screenshot({ path: path.join(shots, `chain-history-${width}.png`), fullPage: true });

    // Replace, overlap, revoke.
    await page.getByRole("button", { name: /^Replace First key/ }).click(); await says("key-status", /old one works for 1 more hour/); await button("I have stored it").click();
    const old = await page.locator("#use-key option").nth(1).getAttribute("value"); await pick("Key", old); await send(/Answered/);
    await button("Let one hour pass").click(); await send(/HTTP 401/);
    await page.getByRole("button", { name: /^Revoke First key/ }).click(); await says("key-status", /is revoked/); assert.equal(await focus(), "key-status");

    // Roles and a removed person.
    await pick("View as", "mem_fin"); await page.getByLabel("Request ID", { exact: true }).fill(first); await button("Look up").click(); await says("lookup-status", /may not do that/); await button("Show this month").click(); await says("statement-status", /Sample for/);
    await pick("View as", "mem_dev"); assert.equal(await page.locator("#statement").isVisible(), false, "a statement does not stay for the next role"); await button("Stop all reads").click(); await says("budget-status", /may not do that/);
    await button("Create key").click(); await button("Confirm").click(); await says("key-status", /Key made/); await button("I have stored it").click(); await send(/Answered/);
    await pick("Request", "transfers"); await send(/Answered/); assert.match(await page.locator("#answer").textContent(), /0x[0-9a-f]{40}/);
    const asked_id = await page.locator("#request-id").inputValue(); await pick("View as", "mem_fin");
    assert.deepEqual([await text("result"), await page.locator("#answer").textContent(), await text("receipt"), await page.locator("#request-id").inputValue(), await button("Have support reverse this charge").count(), await page.locator("#use-key option").count()], ["Nothing sent yet.", "Nothing sent yet.", "", "", 0, 1], "finance sees no earlier request and is offered no key");
    // The role changes while the answer is on its way.
    await pick("View as", "mem_dev"); await page.evaluate(() => { document.getElementById("send").click(); const m = document.getElementById("member"); m.value = "mem_fin"; m.dispatchEvent(new Event("change")); });
    await page.waitForFunction(() => !document.getElementById("send").disabled); await page.waitForTimeout(50); assert.deepEqual([await text("result"), await page.locator("#answer").textContent(), await text("receipt")], ["Nothing sent yet.", "Nothing sent yet.", ""], "a late answer is not shown to the next role");
    await send(/HTTP 401/); await page.getByLabel("Request ID", { exact: true }).fill(asked_id); await button("Look up").click(); await says("lookup-status", /may not do that/);
    await pick("View as", "mem_owner"); await page.getByRole("button", { name: "Remove Developer (sample)" }).click(); await says("people-status", /Keys ended: 1/); assert.match(await text("keys"), /its maker lost the right/); await send(/HTTP 401/);

    assert.ok(asked.every((u) => u.startsWith(url)), "no request leaves the page"); assert.equal(asked.length, 3);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length + document.cookie.length), 0); assert.equal(page.url(), url);
    assert.deepEqual(said, [], "no script error and nothing logged"); assert.equal(findCredentials(await page.content()).length, 0);
    await page.close(); console.log(`PASS ${width}px`);
  }
} finally { await browser?.close(); server.close(); }
