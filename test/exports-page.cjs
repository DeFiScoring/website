#!/usr/bin/env node
// The export history page (/dashboard/exports/, #234) in Chromium against the real /api/v1 dispatcher and
// migrations: list, filter, page, download, rebuild and compare, delete, notices and the public check.
// Synthetic accounts and the committed fixture; no network.
//   node scripts/build-site.mjs && node test/exports-page.cjs     (SHOTS=<dir> also writes screenshots)
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const T = H.counter(), ok = T.check;
H.requireBuilt("dashboard/exports/index.html");
const root = path.join(__dirname, "..");
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
const clone = (v) => JSON.parse(JSON.stringify(v));

const ctx = { window: {} };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, "assets/js/research-export.js"), "utf8"), ctx);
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

(async () => {
  const load = (p) => import(path.join("..", p));
  const { D1 } = await load("test/d1.mjs");
  const { handleV1 } = await load("worker/handlers/v1/index.js");
  const { createSession, signSessionToken } = await load("worker/lib/auth.js");
  globalThis.fetch = async () => { throw new Error("network disabled in test"); };
  const db = new D1("./migrations"), ORIGIN = "https://x.test";
  const env = { HEALTH_DB: db, SESSION_HMAC_KEY: "k", REPORT_RECORDS_ENABLED: "true", REPORT_RETENTION_DAYS: "30" };
  const cookies = {};
  for (const uid of ["u-a", "u-b"]) {
    db.db.prepare("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)").run(uid, Date.now(), Date.now());
    cookies[uid] = "ds_session=" + signSessionToken((await createSession(env, { userId: uid, walletAddress: null, request: new Request(ORIGIN + "/") })).id, "k");
  }
  const api = (uid, method, p, body, o = {}) => handleV1(new Request(ORIGIN + "/api/v1/reports" + p, { method, headers: uid ? { cookie: cookies[uid] } : {}, body: body ?? undefined }), { ...env, ...o.env }, { now: () => o.now ?? Date.now(), reportSources });
  let k = 0;
  const make = async (over = {}, now) => (await (await api("u-a", "POST", "", JSON.stringify({ request_key: `key-${String(++k).padStart(5, "0")}`, type: "asset", subject: SUBJECT, ...over }), { now })).json());

  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const open = async (uid, o = {}) => {
    const s = await H.newPage(browser, base, { width: o.width || 1280, height: o.height || 900, api: async (u, route) => {
      if (o.down?.()) return route.abort();
      if (!u.pathname.startsWith("/api/v1/reports")) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      const q = route.request(), res = await api(uid, q.method(), u.pathname.slice(15) + u.search, q.postData(), o);
      const out = res || new Response('{"error":"not_found"}', { status: 404 });
      return route.fulfill({ status: out.status, headers: Object.fromEntries(out.headers), body: Buffer.from(await out.arrayBuffer()) });
    } });
    await s.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
    await s.page.goto(base + "/dashboard/exports/");
    return s;
  };
  const seen = (p, t) => p.locator("#ex-root").getByText(t).first().waitFor({ timeout: 8000 });
  const inner = (p, s) => p.locator(s).innerText();
  const shot = async (p, n) => { if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, n + ".png"), fullPage: true }); };

  // ── signed out, off, offline, empty ───────────────────────────────────────
  for (const [name, uid, o, text] of [["signed out", null, {}, "Sign in to see your saved exports"], ["switched off", "u-a", { env: { REPORT_RECORDS_ENABLED: "false" } }, "not switched on yet"], ["nothing saved", "u-a", {}, "You have no saved exports"]]) {
    const s = await open(uid, o); await seen(s.page, text);
    ok(`${name}: the page says so and lists nothing`, await s.page.locator("#ex-rows").count() === 0 && s.errors.length === 0);
    await s.ctx.close();
  }
  let down = true;
  const lost = await open("u-a", { down: () => down });
  await seen(lost.page, "could not be reached");
  down = false; await lost.page.getByRole("button", { name: "Try again" }).click(); await seen(lost.page, "You have no saved exports");
  ok("offline: Try again recovers", true);
  await lost.ctx.close();

  // ── list, paging, filters ─────────────────────────────────────────────────
  const T0 = Date.now() - 60 * 60e3;
  const first = await make({}, T0), older = await make({ as_of: "2026-11-24" }, T0 + 1000);
  for (let i = 0; i < 26; i++) await make({}, T0 + 2000 + i * 1000);
  const s = await open("u-a"), p = s.page;
  await p.waitForSelector("#ex-rows");
  const count = () => p.locator("#ex-rows tbody tr").count();
  const one = await count();
  await p.getByRole("button", { name: "Show more" }).click();
  await p.waitForFunction(() => document.querySelectorAll("#ex-rows tbody tr").length === 28);
  ok("25 are shown, then the rest; focus goes to the first new one", one === 25 && await p.evaluate(() => document.activeElement === document.querySelectorAll("#ex-rows summary")[25]));
  await p.fill("#ex-subject", "ast_none"); await p.getByRole("button", { name: "Apply" }).click();
  await seen(p, "No saved export matches");
  await p.fill("#ex-subject", "../x"); await p.getByRole("button", { name: "Apply" }).click();
  await seen(p, "A subject ID has only");
  ok("filters: no match and a bad ID are told apart", true);
  await p.fill("#ex-subject", SUBJECT.id); await p.getByRole("button", { name: "Apply" }).click();
  await p.waitForSelector("#ex-rows");
  await p.getByRole("button", { name: "Show more" }).click();
  await p.waitForFunction(() => document.querySelectorAll("#ex-rows tbody tr").length === 28);

  // ── one report ────────────────────────────────────────────────────────────
  const row = (id) => p.locator(`tr[data-id="${id}"]`);
  await row(first.id).locator("summary").focus(); await p.keyboard.press("Enter");
  for (const f of ["PDF", "CSV", "JSON", "HTML"]) {
    const [d] = await Promise.all([p.waitForEvent("download"), row(first.id).getByRole("button", { name: `Download ${f}` }).click()]);
    const want = Buffer.from(await (await api("u-a", "GET", `/${first.id}/download?format=${f.toLowerCase()}`)).arrayBuffer());
    ok(`${f}: the saved file is byte for byte the stored report`, fs.readFileSync(await d.path()).equals(want) && d.suggestedFilename().endsWith("." + f.toLowerCase()), d.suggestedFilename());
  }
  const rebuild = async (id) => { await row(id).getByRole("button", { name: "Rebuild and compare" }).click(); await row(id).locator("[data-out] > *").first().waitFor(); await p.waitForTimeout(50); return row(id).locator("[data-out]").innerText(); };
  await rebuild(first.id); await p.waitForFunction((id) => /Match\./.test(document.querySelector(`tr[data-id="${id}"] [data-out]`).innerText), first.id);
  ok("rebuild: a match is stated", true);
  world.patch = (x) => { x.rating.value = 1; };
  await rebuild(first.id); await p.waitForFunction((id) => /No match/.test(document.querySelector(`tr[data-id="${id}"] [data-out]`).innerText), first.id);
  ok("rebuild from altered inputs: no match, with the fields that differ", await row(first.id).locator("[data-out] li").count() > 0, await row(first.id).locator("[data-out]").innerText());
  world.patch = null;

  // ── notices and unknown status ────────────────────────────────────────────
  world.changes = [{ snapshot_id: LATEST.snapshot_id, kind: "corrected", at: new Date().toISOString(), changelog_url: "//evil.example/x" }];
  world.gone.add(OLDER.snapshot_id);
  await p.selectOption("#ex-status", "corrected"); await p.getByRole("button", { name: "Apply" }).click();
  await p.waitForFunction(() => /Rating was corrected/.test(document.querySelector("#ex-rows")?.innerText || ""));
  ok("a corrected rating is marked; a link that leaves the site is not shown", await p.locator('#ex-rows a').count() === 0 && /was corrected on/.test(await p.locator("#ex-rows details").first().innerHTML().then((h) => h.replace(/<[^>]+>/g, ""))));
  world.changes[0].changelog_url = "/changelog/#x";
  await p.getByRole("button", { name: "Apply" }).click();
  await p.waitForSelector('#ex-rows a[href="/changelog/#x"]', { state: "attached" });
  await p.selectOption("#ex-status", "inputs_not_retained"); await p.getByRole("button", { name: "Apply" }).click();
  await p.waitForSelector(`tr[data-id="${older.id}"]`);
  ok("lost source data: rebuild is closed with the reason, download stays", await count() === 1 && await row(older.id).locator("[data-act=verify]").isDisabled() && await row(older.id).locator("[data-get=csv]").isEnabled() && /no longer kept/.test(await row(older.id).locator("details").textContent()));
  world.status = false;
  await p.selectOption("#ex-status", "current"); await p.getByRole("button", { name: "Apply" }).click();
  await seen(p, "Show all statuses instead");
  await p.selectOption("#ex-status", ""); await p.getByRole("button", { name: "Apply" }).click();
  await p.waitForFunction(() => /Status not checked/.test(document.querySelector("#ex-rows")?.innerText || ""));
  ok("a status nobody could check is never shown as current", !/\bCurrent\b/.test(await inner(p, "#ex-rows")));
  world.status = true; world.changes = []; world.gone.clear();

  // ── delete ────────────────────────────────────────────────────────────────
  await p.getByRole("button", { name: "Apply" }).click();
  await p.waitForFunction(() => /\bCurrent\b/.test(document.querySelector("#ex-rows").innerText));
  const id = await p.locator("#ex-rows tbody tr").first().getAttribute("data-id");
  await row(id).locator("summary").click();
  await row(id).locator("[data-act=delete]").click();
  ok("delete asks first, with focus on keeping it", await p.evaluate(() => document.activeElement.dataset.act) === "keep");
  await shot(p, "exports-1280");
  await p.keyboard.press("Enter");
  const kept = db.db.prepare("SELECT deleted_at FROM report_records WHERE id = ?").get(id).deleted_at === null;
  await row(id).locator("[data-act=delete]").click(); await row(id).getByRole("button", { name: "Delete report" }).click();
  await seen(p, "Report deleted.");
  ok("keeping changes nothing; deleting removes it from the list and the store", kept && await row(id).count() === 0 && db.db.prepare("SELECT deleted_at FROM report_records WHERE id = ?").get(id).deleted_at !== null);

  // ── public check ──────────────────────────────────────────────────────────
  const pub = async (a, b, t) => { await p.fill("#ex-id", a); await p.fill("#ex-hash", b); await p.locator("#ex-pub button").click(); await seen(p, t); };
  await pub(first.id, first.content_hash, "Known. We made this report");
  await pub(first.id, older.content_hash, "Not known.");
  await pub("x", "y", "not complete");
  ok("the public check: known, not known and incomplete", true);
  const other = await open("u-b"); await seen(other.page, "You have no saved exports");
  ok("another member sees none of these reports", !(await other.page.content()).includes(first.id));
  await other.ctx.close();
  ok("no page error", s.errors.length === 0, s.errors);
  await s.ctx.close();

  // ── widths ────────────────────────────────────────────────────────────────
  for (const width of [320, 390, 1280, 1440]) {
    const w = await open("u-a", { width }); await w.page.waitForSelector("#ex-rows");
    await w.page.locator("#ex-rows summary").first().click();
    if (width === 1440) await w.page.addStyleTag({ content: "html{font-size:200%}" });
    const small = await w.page.evaluate(() => [...document.querySelectorAll("#ex-root button,#ex-root summary,#ex-root select,#ex-root input")].filter((x) => x.getClientRects().length && x.getBoundingClientRect().height < 44).map((x) => x.id || x.textContent));
    ok(`${width}${width === 1440 ? " with 200% text" : ""}: fits, and every control is at least 44 px high`, (await H.horizontalOverflow(w.page)) <= 0 && !small.length, small);
    if (width === 390) await shot(w.page, "exports-390");
    await w.ctx.close();
  }
  await browser.close(); server.close();
  console.log(`\nexports-page: ${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.log(`  FAIL  stopped: ${e.message.slice(0, 900)}\n${e.stack.split("\n").filter((l) => /exports-page/.test(l)).slice(0, 2).join("\n")}`); process.exit(1); });
