// /dashboard/portfolios/ (#845, #847, #1024) in headless Chromium at 1280, 390
// and 320 px, with the real handlers behind /api (test/lib/portfolios-world.mjs).
//   printf 'portfolios_page: true\n' > /tmp/flag.yml
//   SITE_CONFIG=_config.yml,/tmp/flag.yml SITE_OUT=/tmp/site-pf node scripts/build-site.mjs
//   SITE_DIR=/tmp/site-pf node test/portfolios-browser.mjs [--shots <dir>]
// Emulated widths and scripted accessibility checks: not a phone, a wallet app
// or a screen reader.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { world, W, acct } from "./lib/portfolios-world.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const axe = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
H.requireBuilt("dashboard/portfolios/index.html");
const SHOTS = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const c = H.counter();
const browser = await chromium.launch(H.chromiumLaunchOptions());
const server = await H.serve();
const base = `http://127.0.0.1:${server.address().port}`;

const only = Number(process.argv[process.argv.indexOf("--width") + 1]) || 0; // one width, to run them side by side
for (const [width, height] of [[1280, 900], [390, 844], [320, 568]].filter(([x]) => !process.argv.includes("--width") || x === only)) {
  const at = (n) => `${width}px ${n}`;
  const open = async (w, query = "", { auth = {}, fake, wait = true } = {}) => {
    const sent = [];
    const r = await H.newPage(browser, base, { width, height, deviceScaleFactor: SHOTS ? 2 : 1, api: async (u, route) => {
      const req = route.request();
      if (!/^\/api\/(v1\/portfolio|wallets$|watched-wallets$)/.test(u.pathname)) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      if (req.method() !== "GET") sent.push([req.method(), u.pathname, req.postData()]);
      const f = await fake?.(u, req);
      if (f === "drop") return route.abort();
      const a = f || await w.api(req.method(), u.pathname + u.search, req.postData(), { ...auth, ifMatch: req.headers()["if-match"] });
      return route.fulfill({ status: a.status, contentType: "application/json", body: typeof a.body === "string" ? a.body : JSON.stringify(a.body) });
    } });
    await r.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch { /* storage off */ } });
    await r.page.goto(base + "/dashboard/portfolios/" + query);
    if (wait) await ready(r.page);
    return { ...r, sent };
  };
  const ready = (p) => p.waitForFunction(() => !document.getElementById("pf-state").hasAttribute("aria-busy") || document.getElementById("pf-state").hidden);
  const act = async (p, sel) => { await p.locator(sel).first().click(); await p.waitForFunction(() => !document.getElementById("pf-main").hasAttribute("aria-busy")); };
  const msg = (p) => p.locator("#pf-msg").innerText();
  const text = (p) => p.locator("#pf-root").innerText();
  const focus = (p) => p.evaluate(() => document.activeElement.id);
  const tick = (p, h) => p.locator(`#pf-choices input[value="${W(h)}"]`).check();
  const ticks = (p) => p.locator("#pf-choices input:checked").count();
  const audit = async (p, name) => {
    await p.addScriptTag({ content: axe });
    const v = (await p.evaluate(() => window.axe.run("#pf-root", { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] }))).violations;
    c.check(at(`${name}: no accessibility violation, no sideways scroll`), !v.length && (await H.horizontalOverflow(p)) <= 0, [v.map((x) => [x.id, x.nodes[0].target]), await H.horizontalOverflow(p)]);
  };
  const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`), fullPage: true }); };

  { // from nothing to a portfolio with wallets, then undo, pause and remove
    const w = world(), { page, ctx, errors, sent } = await open(w);
    c.check(at("no portfolio: says so, offers to create one, and nothing else"), /No portfolio yet/.test(await text(page)) && await page.locator("#pf-add-card").isHidden() && sent.length === 0, await text(page));
    await audit(page, "no portfolio"); await shot(page, "empty");
    await act(page, "#pf-new button");
    c.check(at("a name is needed: message, field marked and focused, nothing sent"), /Enter a name/.test(await page.locator("#pf-name-err").innerText()) && await focus(page) === "pf-name" && sent.length === 0);
    await page.fill("#pf-name", "Main <i>book</i>"); await page.keyboard.press("Enter");
    await page.waitForSelector("#pf-add-card:not([hidden])");
    c.check(at("created by keyboard; the link names it; focus on its heading"), /\?portfolio=prt_/.test(page.url()) && await focus(page) === "pf-book-h" && await page.locator("#pf-root i").count() === 0, [page.url(), await focus(page)]);
    c.check(at("linked and watched limits are shown apart; no wallet is ticked for you"), /Linked 2 of \d+ · Watched 2 of \d+/.test(await text(page)) && await ticks(page) === 0, await page.locator("#pf-capacity").innerText());
    await tick(page, "a1"); await tick(page, "d1"); await act(page, '[data-act="add"]');
    const id = new URL(page.url()).searchParams.get("portfolio");
    c.check(at("two ticked wallets are added, and only those"), (await w.members(id)).members.map((m) => m.account_id).join() === [acct("a1"), acct("d1")].join() && /Added 2 wallets on Ethereum/.test(await msg(page)), await msg(page));
    await page.selectOption("#pf-chain", "10");
    c.check(at("the same wallet can be added on another network"), await page.locator(`#pf-choices input[value="${W("a1")}"]`).isEnabled());
    await page.selectOption("#pf-chain", "1");
    c.check(at("a wallet already in the portfolio cannot be ticked again"), await page.locator(`#pf-choices input[value="${W("a1")}"]`).isDisabled());
    await audit(page, "with wallets"); await shot(page, "wallets");

    await act(page, `[data-act="pause"][data-account="${acct("d1")}"]`);
    c.check(at("pause is stored and said"), (await w.members(id)).members[1].monitored === false && /Paused/.test(await msg(page)));
    await act(page, '[data-act="undo"]');
    c.check(at("undo restores it, once"), (await w.members(id)).members[1].monitored === true && await page.locator('[data-act="undo"]').isHidden(), await msg(page));

    const n = sent.length;
    await page.locator(`[data-act="remove"][data-account="${acct("d1")}"]`).click();
    c.check(at("removing asks first and says what stops and what is kept"), /stops being read/.test(await page.locator("#pf-confirm").innerText()) && /history stays/.test(await page.locator("#pf-confirm").innerText()) && await focus(page) === "pf-confirm-h" && sent.length === n);
    await audit(page, "removal question"); await shot(page, "remove");
    await page.keyboard.press("Escape");
    c.check(at("cancelling changes nothing and returns focus to the button"), sent.length === n && await page.evaluate(() => document.activeElement.dataset.act) === "remove");
    await page.locator(`[data-act="remove"][data-account="${acct("d1")}"]`).click(); await act(page, '[data-act="yes"]');
    c.check(at("removed after the yes; it stays watched on the account"), (await w.members(id)).members.length === 1 && await page.locator(`#pf-choices input[value="${W("d1")}"]`).isEnabled());
    c.check(at("no script error"), !errors.length, errors);
    await ctx.close();
  }
  { // an address pasted to watch
    const w = world(), id = await w.make("Main", [["a1", "linked"]]), { page, ctx, sent } = await open(w, "?portfolio=" + id);
    const paste = async (v) => { await page.fill("#pf-address", v); await act(page, "#pf-watch button"); return page.locator("#pf-address-err").innerText(); };
    c.check(at("a private key is refused, cleared from the field and never sent"), /private key/.test(await paste("0x" + "7".repeat(64))) && await page.inputValue("#pf-address") === "" && sent.length === 0);
    c.check(at("an address on an unsupported network says why"), /not supported yet/.test(await paste("bc1q" + "a".repeat(38))) && sent.length === 0);
    await audit(page, "refused address");
    c.check(at("a wallet already there is not added twice"), /already in this portfolio/.test(await paste(W("a1"))) && sent.length === 0);
    await paste(W("e5"));
    c.check(at("a new address is watched and added with no connection or signature"), (await w.members(id)).members.some((m) => m.account_id === acct("e5") && m.source === "watched") && /Watching and added/.test(await msg(page)), await msg(page));
    await ctx.close();
  }
  { // leaving for a wallet app and coming back
    const w = world(), id = await w.make("Main", [["a1", "linked"]]), other = await w.make("Other"), { page, ctx } = await open(w, "?portfolio=" + id);
    await page.selectOption("#pf-chain", "8453"); await tick(page, "d1"); await tick(page, "a2");
    await page.reload(); await ready(page);
    c.check(at("back from another app: same portfolio, network and ticks"), await page.inputValue("#pf-pick") === id && await page.inputValue("#pf-chain") === "8453" && await ticks(page) === 2);
    await page.evaluate(() => window.DefiState?.setWallet?.("0x" + "d1".repeat(20)));
    c.check(at("a different active wallet changes neither the portfolio nor the ticks"), await page.inputValue("#pf-pick") === id && await ticks(page) === 2);
    await w.json("POST", `/api/v1/portfolios/${id}/members`, JSON.stringify({ op: "join", chain: 1, address: W("d2"), source: "watched" }), { ifMatch: '"1"' });
    await page.reload(); await ready(page);
    c.check(at("changed meanwhile: the ticks are dropped and the page says so"), await ticks(page) === 0 && /changed while you were away/.test(await msg(page)), await msg(page));
    await page.selectOption("#pf-chain", "1"); await tick(page, "d1");
    await page.evaluate(() => { const get = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { return get.call(this, k, k.endsWith("book-return") ? v.replace(/"expires_at":\d+/, '"expires_at":1') : v); }; });
    await page.reload(); await ready(page);
    c.check(at("too long away: the ticks have expired and the page says so"), await ticks(page) === 0 && /have expired/.test(await msg(page)), await msg(page));
    await tick(page, "d1"); await page.selectOption("#pf-pick", other);
    await page.waitForFunction((o) => location.search.includes(o) && !document.getElementById("pf-main").hasAttribute("aria-busy"), other);
    c.check(at("opening another portfolio does not carry the ticks over"), await ticks(page) === 0);
    await ctx.close();
  }
  { // two tabs, a lost answer, a plan limit
    const w = world(), id = await w.make("Main", [["a1", "linked"]]);
    let mode = null;
    const { page, ctx } = await open(w, "?portfolio=" + id, { fake: (u, req) => (mode === "drop" && req.method() === "POST" ? "drop"
      : mode === "limit" && u.pathname === "/api/watched-wallets" && req.method() === "POST" ? { status: 402, body: { success: false, error: "watchlist_limit_reached" } } : null) });
    await w.json("POST", `/api/v1/portfolios/${id}/members`, JSON.stringify({ op: "join", chain: 1, address: W("d2"), source: "watched" }), { ifMatch: '"1"' });
    await tick(page, "d1"); await act(page, '[data-act="add"]');
    c.check(at("changed in another tab: nothing saved, the newer list is shown, the tick is kept"), (await w.members(id)).version === 2 && /changed somewhere else/.test(await msg(page)) && /d2d2/.test(await page.locator("#pf-members").innerText()) && await ticks(page) === 1, await msg(page));
    await act(page, '[data-act="add"]');
    c.check(at("a second try against the newer version works"), (await w.members(id)).version === 3);
    mode = "drop"; await act(page, `[data-act="leave-out"][data-account="${acct("d1")}"]`);
    c.check(at("a lost request is not reported as done"), /did not get through/.test(await msg(page)) && (await w.members(id)).version === 3);
    mode = "limit"; await page.fill("#pf-address", W("e6")); await act(page, "#pf-watch button");
    c.check(at("the plan's limit for watched wallets is named"), /limit for watched wallets/.test(await page.locator("#pf-address-err").innerText()) && (await w.members(id)).version === 3);
    await ctx.close();
  }
  { // a smaller plan
    const w = world(), id = await w.make("Main", [["a1", "linked"], ["a2", "linked"]]);
    await w.setTier("free");
    const { page, ctx, sent } = await open(w, "?portfolio=" + id), review = page.locator("#pf-review");
    c.check(at("a smaller plan: what pauses, what stays, and no choice made for you"), /Your plan covers 1 linked wallet/.test(await review.innerText()) && /stay in every portfolio with their history/.test(await review.innerText()) && await review.locator("input:checked").count() === 0, await review.innerText());
    c.check(at("until then no linked wallet is shown as monitored"), (await page.locator("#pf-members").innerText()).match(/On hold/g)?.length === 2 && !/Monitored/.test(await page.locator("#pf-members").innerText()));
    c.check(at("a label shows as text, not markup"), /Cold <b>store<\/b>/.test(await review.innerText()));
    await audit(page, "plan choice"); await shot(page, "plan");
    await act(page, '[data-act="snapshot"]');
    c.check(at("no snapshot until the choice is made"), /Choose which linked wallets/.test(await msg(page)));
    const n = sent.length;
    await act(page, '[data-act="keep"]');
    c.check(at("the wrong number is refused before anything is sent"), /Choose exactly 1/.test(await page.locator("#pf-keep-err").innerText()) && sent.length === n);
    await review.locator(`input[value="${W("a2")}"]`).check(); await act(page, '[data-act="keep"]');
    const now = (await w.members(id)).members;
    c.check(at("the chosen wallet stays monitored; the other is paused and still a member"), now.length === 2 && now.find((m) => m.account_id === acct("a2")).monitored && !now.find((m) => m.account_id === acct("a1")).monitored && await review.innerText() === "", now);
    await ctx.close();
  }
  { // snapshots
    const w = world(), id = await w.make("Main", [["a1", "linked"], ["d1", "watched"]]), { page, ctx, sent } = await open(w, "?portfolio=" + id);
    await act(page, '[data-act="snapshot"]');
    c.check(at("a snapshot nobody has read says so, with no figure"), /Nothing has been read for this snapshot yet/.test(await page.locator("#pf-snap").innerText()) && await focus(page) === "pf-snap-h", await page.locator("#pf-snap").innerText());
    const job = await page.locator("#pf-snap [data-snapshot]").getAttribute("data-snapshot");
    await w.views.sealJob(job, [{ kind: "wallet", key: acct("a1"), chain: "eip155:1", outcome: "ok", observed_at: 1, input_hash: "h", rows: [] }]);
    await page.reload(); await ready(page); await act(page, '[data-act="open-snapshot"]');
    const t = await page.locator("#pf-snap").innerText();
    c.check(at("a partial snapshot names the wallet that was not read; an empty one is nothing held"), /Partial/.test(t) && /Missing/.test(t) && /0xd1d1…d1d1 on Ethereum: not read/.test(t) && /0xa1a1…a1a1 on Ethereum: nothing held/.test(t), t);
    await audit(page, "partial snapshot"); await shot(page, "snapshot");
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    c.check(at("200% text: no sideways scroll"), (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
    await page.locator('[data-act="delete"]').click();
    c.check(at("deleting counts what goes"), /2 wallets and 1 snapshot/.test(await page.locator("#pf-confirm").innerText()));
    await act(page, '[data-act="yes"]');
    c.check(at("deleted only after the yes"), sent.filter((s) => s[0] === "DELETE").length === 1 && /No portfolio yet/.test(await text(page)) && await page.locator("#pf-lab").isHidden());
    await ctx.close();
  }
  { // a report over two wallets, from a snapshot (#871)
    const w = world(), id = await w.make("Main", [["a1", "linked"], ["d1", "watched"]]), ONE = "ast_" + "1".repeat(26), TWO = "ast_" + "2".repeat(26);
    w.sql("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, created_at) VALUES ('src_1', ?, 'file', 'f', 1)", id);
    w.sql("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, preview_json, created_at) VALUES ('run_1', ?, 'src_1', 'confirmed', '{}', 1)", id);
    [ONE, TWO].forEach((a, i) => w.sql("INSERT INTO portfolio_positions (position_id, portfolio_id, source_id, run_id, chain, asset_id, raw_ref, quantity, read, provenance_json, created_at) VALUES (?, ?, 'src_1', 'run_1', 'base', ?, 'x', '1', 'ok', '{}', 1)", "pos_" + i, id, a));
    let down = false;
    const { page, ctx, sent, errors } = await open(w, "?portfolio=" + id, { fake: (u) => (down && u.pathname.endsWith("/report") ? { status: 503, body: {} } : null) });
    await act(page, '[data-act="snapshot"]');
    c.check(at("report: not offered on a snapshot nobody has read"), await page.locator('[data-act="report"]').count() === 0);
    const job = await page.locator("#pf-snap [data-snapshot]").getAttribute("data-snapshot"), t = Date.parse((await w.views.loadView("usr_a", id, job)).job.cutoff);
    const read = (kind, key, rows) => ({ kind, key, outcome: "ok", observed_at: t, input_hash: "sha256:" + kind + key.slice(-3), rows, ...(kind === "wallet" ? { chain: "eip155:1" } : {}) });
    await w.views.sealJob(job, [read("wallet", acct("a1"), [{ asset_id: ONE, quantity: "10" }]), read("wallet", acct("d1"), [{ asset_id: ONE, quantity: "5" }, { asset_id: TWO, quantity: "1" }]),
      ...[[ONE, "2"], [TWO, "900"]].flatMap(([a, p]) => [read("market", a, [{ price: p }]), read("token", a, [{ decimals: 18 }])])]);
    await act(page, '[data-act="open-snapshot"]');
    down = true; await act(page, '[data-act="report"]');
    c.check(at("report: a failed read says so and opens nothing"), /could not do that/.test(await msg(page)) && await page.locator("#pf-report").count() === 0, await msg(page));
    down = false; await act(page, '[data-act="report"]');
    const card = await page.locator("#pf-report").innerText();
    c.check(at("report: the choice says loans are not read and the file holdings stay out; focus on it"), /Loans are not read/.test(card) && /2 holdings recorded from a file are not in this report/.test(card) && await focus(page) === "pf-report-h" && await page.locator('#pf-report input:checked').count() === 0, card);
    await audit(page, "report choice"); await shot(page, "report");
    const n = sent.length;
    await page.locator(`#pf-report input[value="${TWO}"]`).check();
    await page.route("**/dashboard/reports/**", (r) => r.fulfill({ contentType: "text/html", body: "<title>reports</title>" }));
    await Promise.all([page.waitForURL(/\/dashboard\/reports\/\?from=portfolios$/), page.locator('[data-act="report-open"]').click()]);
    const h = JSON.parse(await page.evaluate(() => sessionStorage.getItem("defiscoring.pro.handoff")));
    const value = (a) => h.input.positions.filter((p) => p.asset === a && p.status === "assessed").map((p) => p.value).sort();
    c.check(at("report: both wallets are handed to the Reports page, the ticked asset only as excluded, nothing was written"), h.schema === "report-handoff/1" && value(ONE).join() === "10,20" && value(TWO).length === 0
      && h.view.excluded.length === 1 && h.input.wallet_scope.length === 2 && sent.length === n && !/0x[0-9a-f]{40}/i.test(JSON.stringify(h)) && !errors.filter((e) => !/503/.test(e)).length, [h.view, errors]);
    await ctx.close();
    const again = await open(w, "?portfolio=" + id);
    await w.json("POST", `/api/v1/portfolios/${id}/members`, JSON.stringify({ op: "remove", chain: 1, address: W("d1") }), { ifMatch: '"2"' });
    await act(again.page, '[data-act="open-snapshot"]');
    c.check(at("report: not offered once the wallets have changed"), /have changed since/.test(await again.page.locator("#pf-snap").innerText()) && await again.page.locator('[data-act="report"]').count() === 0);
    await again.ctx.close();
  }
  { // a file, through the import page and the real import routes
    const w = world(), id = await w.make("Main", [["a1", "linked"]]), { page, ctx, sent } = await open(w, "?portfolio=" + id);
    c.check(at("a scenario starts from here with this portfolio chosen"), await page.locator("#pf-lab").innerText() === "Run a scenario" && await page.locator("#pf-lab").evaluate((a) => a.pathname + a.search) === "/dashboard/stress-lab/?portfolio=" + id, await page.locator("#pf-lab").getAttribute("href"));
    await page.locator("#pf-import").click(); await page.waitForSelector("#pi-paste");
    const paste = async (t) => { await page.fill("#pi-paste", t); await page.locator("#pi-form button").click(); await page.waitForFunction(() => !document.getElementById("pi-out").hasAttribute("aria-busy") && document.getElementById("pi-out").innerHTML !== ""); };
    const count = () => w.one("SELECT (SELECT COUNT(*) FROM portfolio_positions) held, (SELECT COUNT(*) FROM portfolio_sources WHERE type = 'file') sources, (SELECT COUNT(*) FROM portfolio_import_runs WHERE status = 'preview') open");
    await paste("chain,contract,quantity\nethereum," + W("c1") + ",-1");
    c.check(at("import: a bad row is named and nothing is stored"), /negative/.test(await page.locator("#pi-out").innerText()) && Object.values(count()).join() === "0,0,0", count());
    await paste("chain,contract,quantity\nethereum," + W("c1") + ",1.5");
    await page.waitForSelector("[data-confirm]");
    c.check(at("import: the preview stores no holding"), Object.values(count()).join() === "0,1,1", count());
    await paste("chain,contract,quantity\nethereum," + W("c1") + ",1.50\nethereum," + W("c2") + ",0.000000000000000001");
    await page.waitForFunction(() => document.querySelectorAll("#pi-out tr[data-row]").length === 2);
    c.check(at("import: a corrected file replaces the earlier preview"), Object.values(count()).join() === "0,1,1", count());
    await page.locator("[data-confirm]").click(); await page.waitForSelector('[data-banner="imported"]');
    c.check(at("import: confirmed holdings are stored to the last digit"), count().held === 2 && /2 position/.test(await page.locator("#pi-out").innerText()) && w.all("SELECT quantity FROM portfolio_positions ORDER BY quantity").map((r) => r.quantity).join() === "0.000000000000000001,1.50", [count(), sent.slice(-2)]);
    await ctx.close();
  }
  // The pages that show one portfolio send a reader who opened them without one to this list.
  for (const p of ["/research/portfolio/", "/research/portfolio/import/"]) {
    const { page, ctx } = await H.newPage(browser, base, { width, height }), link = page.locator('[data-defi-view] [data-state="empty"] a');
    await page.goto(base + p);
    const said = await page.locator('[data-state="empty"]').innerText(), name = await link.innerText();
    await link.click(); await page.waitForSelector("#pf-root");
    c.check(at(`${p} without a portfolio: "Your portfolios" opens this page`), /No portfolio chosen/.test(said) && name === "Your portfolios" && new URL(page.url()).pathname === "/dashboard/portfolios/", [said, page.url()]);
    await ctx.close();
  }
  { // who may see what
    const w = world(), theirs = await w.make("Theirs secret", [["b1", "linked"]], "ses_b");
    const say = async (name, query, opts, re) => {
      const { page, ctx } = await open(w, query, opts), t = await text(page);
      c.check(at(name), re.test(t) && !/secret|0xb1b1/.test(t) && await page.locator("#pf-main").isHidden(), t);
      await audit(page, name); await ctx.close();
    };
    await say("signed out: a sign-in link, no data", "", { auth: { sid: null } }, /Sign in to see your portfolios/);
    await say("another person's portfolio: not found", "?portfolio=" + theirs, {}, /Portfolio not found/);
    await say("routes switched off: not available", "", { auth: { off: true } }, /not available right now/);
    await say("server error: says so", "", { fake: () => ({ status: 500, body: {} }) }, /could not be loaded/);
    const id = await w.make("Mine", [["a1", "linked"]]), auth = {}, { page, ctx } = await open(w, "?portfolio=" + id, { auth });
    auth.sid = null; await act(page, `[data-act="pause"][data-account="${acct("a1")}"]`);
    c.check(at("signed out while open: the wallets are taken off the page"), /Sign in to see/.test(await text(page)) && !/0xa1a1/.test(await page.locator("#pf-root").innerHTML()), await text(page));
    await ctx.close();
  }
}
await browser.close();
server.close();
console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
process.exit(c.failed ? 1 : 0);
