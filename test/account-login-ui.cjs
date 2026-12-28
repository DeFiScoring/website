// Exercise the account page with synthetic identities and no external traffic.
// The build-browser suite supplies the same static site and Chromium as onboarding.
const assert = require("node:assert/strict");

module.exports = async function accountLoginCases(browser, base) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let signedIn = false;
  let enabled = true;
  let method = "email";
  let googleOpened = false;
  let googleFails = false;
  let dead = false; // the session ended: data calls answer 401
  let logoutFails = null; // what signing out answers instead: a status, or "drop"
  let portalAsked = null;
  let extra = {}, removals = 0, removeError = null, revokeFails = false;
  const address = "0x1111111111111111111111111111111111111111";
  const { toChecksumAddress } = await import("../worker/lib/auth.js");
  const coinbaseAddress = "0x" + "ab".repeat(20);
  const checksum = toChecksumAddress(coinbaseAddress);
  let coinbaseVerified = 0;
  const coinbaseMessages = [];
  await context.addInitScript(({ address, coinbaseAddress, checksum }) => {
    function decode(data) {
      if (!/^0x(?:[\da-f]{2})+$/i.test(data)) throw new Error("expected_hex_signing_data");
      return new TextDecoder().decode(Uint8Array.from(data.slice(2).match(/../g), byte => parseInt(byte, 16)));
    }
    const detail = {
      info: { uuid: "test-wallet", rdns: "test.wallet", name: "Fixture Wallet" },
      provider: {
        async request({ method, params }) {
          if (method === "eth_requestAccounts") return [address];
          if (method === "eth_chainId") return "0x1";
          if (method === "personal_sign" && params[1] === address && decode(params[0]).includes("Nonce: fixtureNONCE")) return "fixture-signature";
          throw new Error("unexpected_wallet_request");
        },
      },
    };
    window.addEventListener("eip6963:requestProvider", () => {
      window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
    });
    const coinbase = window.coinbaseFixture = { chain: "0x2105", nextChain: null, decline: false, messages: [] };
    window.ethereum = {
      isCoinbaseBrowser: true,
      async request({ method, params }) {
        if (method === "eth_requestAccounts") return [coinbaseAddress];
        if (method === "eth_chainId") {
          const chain = coinbase.chain;
          if (coinbase.nextChain) { coinbase.chain = coinbase.nextChain; coinbase.nextChain = null; }
          return chain;
        }
        if (method !== "personal_sign" || params[1] !== coinbaseAddress) throw new Error("unexpected_coinbase_request");
        const message = decode(params[0]);
        if (message.split("\n")[1] !== checksum || !message.includes("\nChain ID: 8453\n")) throw new Error("invalid_coinbase_siwe");
        coinbase.messages.push(message);
        if (coinbase.decline) throw Object.assign(new Error("wallet cancelled"), { code: 4001 });
        return "fixture-coinbase-signature";
      },
    };
  }, { address, coinbaseAddress, checksum });
  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== base) return route.abort();
    const reply = (status, json) => route.fulfill({ status, json });
    if (url.pathname === "/api/billing/portal") portalAsked = req.postDataJSON();
    if (dead && /^\/api\/(account|billing|wallets|keys|auth\/(me|identities))/.test(url.pathname)) return reply(401, { success: false, error: "unauthorized" });
    switch (url.pathname) {
      case "/api/auth/me":
        return signedIn
          ? reply(200, { success: true, user: { primary_wallet: null }, subscription: { tier: "free" } })
          : reply(401, { success: false });
      case "/api/auth/identities":
        return reply(200, { success: true, [method]: true, ...(method === "email" ? { email_address: "analyst@example.test" } : {}), ...extra });
      case "/api/auth/identities/google":
        assert.equal(req.method(), "DELETE");
        removals++;
        if (removeError) return reply(removeError === "recent_signin_required" ? 403 : 500, { success: false, error: removeError });
        extra = {};
        return reply(200, { success: true, removed: "google", sessions_ended: 0 });
      case "/api/auth/sessions/revoke-all":
        assert.equal(req.method(), "POST");
        if (revokeFails) return reply(500, { success: false, error: "internal_error" });
        signedIn = false;
        return reply(200, { success: true, sessions_ended: 3 });
      case "/api/auth/methods":
        return reply(200, { wallet: true, email: enabled, google: enabled });
      case "/api/wallets":
        return reply(200, { success: true, wallets: [] });
      case "/api/auth/email/start":
        assert.deepEqual(req.postDataJSON(), { email: "analyst@example.test", intent: "login" });
        return reply(202, { success: true, challenge_id: "fixture-challenge" });
      case "/api/auth/email/verify": {
        const { challenge_id, code } = req.postDataJSON();
        assert.equal(challenge_id, "fixture-challenge");
        if (code !== "00001234") return reply(401, { success: false, error: "invalid_or_expired_code" });
        signedIn = true;
        return reply(200, { success: true });
      }
      case "/api/auth/nonce": {
        const walletAddress = url.searchParams.get("address");
        const chain = url.searchParams.get("chain_id");
        if (walletAddress === coinbaseAddress) {
          if (chain === "84532") return reply(400, { success: false, error: "unsupported_chain" });
          assert.equal(chain, "8453");
          return reply(200, { success: true, nonce: "fixtureNONCE", address_checksum: checksum });
        }
        assert.equal(walletAddress, address);
        assert.equal(chain, "1");
        return reply(200, { success: true, nonce: "fixtureNONCE" });
      }
      case "/api/auth/verify": {
        const { message, signature } = req.postDataJSON();
        if (signature === "fixture-coinbase-signature") {
          assert.match(message, /\nChain ID: 8453\n/);
          coinbaseVerified++;
          coinbaseMessages.push(message);
        } else {
          assert.equal(signature, "fixture-signature");
          assert.match(message, /\nChain ID: 1\n/);
        }
        method = "wallet";
        signedIn = true;
        return reply(200, { success: true });
      }
      case "/api/wallets/link": {
        const { message, signature } = req.postDataJSON();
        assert.equal(signature, "fixture-coinbase-signature");
        assert.match(message, /Link this wallet to your DeFi Scoring account\./);
        assert.match(message, /\nChain ID: 8453\n/);
        coinbaseMessages.push(message);
        extra.wallet = true;
        return reply(200, { success: true });
      }
      case "/api/auth/logout":
        if (logoutFails) return logoutFails === "drop" ? route.abort() : reply(logoutFails, { success: false, error: "internal_error" });
        signedIn = false;
        return reply(200, { success: true });
      case "/api/auth/google/start":
        googleOpened = true;
        if (googleFails) return route.fulfill({ status: 303, headers: { location: "/account/?auth_error=google" } });
        method = "google";
        signedIn = true;
        return route.fulfill({ status: 303, headers: {
          location: url.searchParams.get("intent") === "link" ? "/account/?signin=google_link" : "/account/?signin=google",
        } });
      default:
        return url.pathname.startsWith("/api/") ? reply(404, { success: false }) : route.continue();
    }
  });
  try {
    await page.goto(base + "/account/?next=" + encodeURIComponent("//external.example/"));
    await page.getByLabel("Email address").fill("analyst@example.test");
    await page.getByRole("button", { name: "Send sign-in code" }).click();
    const input = page.getByLabel("Eight-digit code from your email");
    await input.fill("00001111");
    await page.getByRole("button", { name: "Verify and sign in" }).click();
    const wrongCode = page.getByRole("alert").filter({ hasText: "could not be verified" });
    await wrongCode.waitFor();
    // The message stands at the field, belongs to it, and looks like an error.
    await page.waitForFunction(() => document.activeElement.id === "account-code", null, { timeout: 5000 });
    assert.deepEqual(await input.evaluate((el) => {
      const said = document.getElementById(el.getAttribute("aria-describedby"));
      const plain = getComputedStyle(document.getElementById("account-status"));
      return { invalid: el.getAttribute("aria-invalid"), next: el.nextElementSibling === said, colour: getComputedStyle(said).color !== plain.color, bold: Number(getComputedStyle(said).fontWeight) >= 600 };
    }), { invalid: "true", next: true, colour: true, bold: true });
    await input.fill("00001234");
    await page.getByRole("button", { name: "Verify and sign in" }).click();
    await page.getByText("Linked sign-in methods: email.").waitFor();
    assert.equal(new URL(page.url()).origin, base);
    assert.equal(await page.locator("#account-who").innerText(), "Account: analyst@example.test");
    assert.equal(await page.locator("#account-plan").innerText(), "Plan: Free. See plans");
    assert.equal(await page.locator("#account-plan a").getAttribute("href"), "/pricing/");
    assert.ok(await page.getByRole("button", { name: "Link a crypto wallet" }).isVisible());
    assert.ok(await page.getByRole("button", { name: "Link a Google account" }).isVisible());
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("button", { name: "Continue with Google" }).waitFor();
    await page.getByRole("status").filter({ hasText: "You have signed out." }).waitFor();
    await page.goto(base + "/account/?next=" + encodeURIComponent("/dashboard/settings/"));
    await page.getByRole("button", { name: "Continue with Google" }).click();
    await page.waitForURL(base + "/dashboard/settings/");
    assert.ok(googleOpened);
    signedIn = false;
    await page.goto(base + "/account/");
    await page.getByRole("button", { name: "Continue with Google" }).click();
    await page.waitForURL(base + "/dashboard/");
    // #255: a signed-out refusal on a research page returns there (same origin,
    // path only); look-alike and non-page paths still fall back to /dashboard/.
    for (const [next, landing] of [
      ["/research/views/?view=fixture-view", "/research/views/?view=fixture-view"],
      ["/research/?band=low", "/research/?band=low"],
      ["/researcher/", "/dashboard/"],
      ["/api/auth/logout", "/dashboard/"],
      ["https://external.example/research/", "/dashboard/"],
    ]) {
      signedIn = false;
      await page.goto(base + "/account/?next=" + encodeURIComponent(next));
      await page.getByRole("button", { name: "Continue with Google" }).click();
      await page.waitForURL(base + landing);
    }
    // Sent here from a checkout: the page names the plan it goes back to, also
    // after a Google attempt that failed. From anywhere else it names the page.
    const comesBack = page.locator("#account-return");
    const to = place => `After you sign in you will return to ${place}.`;
    const line = plan => to(`checkout for ${plan}`);
    for (const [next, says] of [
      ["/pricing/?checkout=pro", line("Pro")],
      ["/pricing/?checkout=plus", line("Plus")],
      ["/pricing/", to("the Pricing page")],
      ["/pricing/?checkout=enterprise", to("the Pricing page")],
      ["/pricing/?checkout=constructor", to("the Pricing page")],
      ["/dashboard/?checkout=pro", to("the dashboard")],
      ["/dashboard/alerts/", to("the Alerts page")],
      ["/dashboard/constructor/", to("the dashboard")],
      ["/research/assets/x/", to("the research pages")],
      ["/api/auth/logout", null],
      ["//external.example/pricing/?checkout=pro", null],
      ["https://external.example/pricing/?checkout=pro", null],
    ]) {
      signedIn = false;
      await page.goto(base + "/account/?next=" + encodeURIComponent(next));
      await page.getByText("Choose a sign-in method.").waitFor();
      assert.equal(await comesBack.isVisible() ? await comesBack.innerText() : null, says, next);
    }
    googleFails = true;
    await page.goto(base + "/account/?next=" + encodeURIComponent("/pricing/?checkout=plus"));
    await page.getByRole("button", { name: "Continue with Google" }).click();
    await page.getByRole("alert").filter({ hasText: "Google sign-in did not finish" }).waitFor();
    assert.equal(await comesBack.innerText(), line("Plus"));
    googleFails = false;
    // #809: a failed sign-in keeps the original permitted route, its filters
    // and the focused row, so a retry by another method lands where it began.
    signedIn = false;
    googleFails = true;
    const origin809 = "/dashboard/portfolio/?chain=base#row-3";
    await page.goto(base + "/account/?next=" + encodeURIComponent(origin809));
    await page.getByRole("button", { name: "Continue with Google" }).click();
    await page.waitForURL(base + "/account/");
    googleFails = false;
    await page.getByLabel("Email address").fill("analyst@example.test");
    await page.getByRole("button", { name: "Send sign-in code" }).click();
    await page.getByLabel("Eight-digit code from your email").fill("00001234");
    await page.getByRole("button", { name: "Verify and sign in" }).click();
    await page.waitForURL(base + origin809);
    method = "wallet";
    await page.goto(base + "/account/");
    await page.getByRole("button", { name: "Link a Google account" }).click();
    await page.getByText("Linked sign-in methods: Google.").waitFor();
    assert.equal(new URL(page.url()).pathname, "/account/");
    // #255: the only method has no remove button; with a second one it can be
    // removed, a refusal is explained, and a dismissed question sends nothing.
    const removeGoogle = page.getByRole("button", { name: "Remove Google sign-in" });
    assert.equal(await removeGoogle.isVisible(), false);
    method = "wallet";
    extra = { google: true };
    await page.goto(base + "/account/");
    await removeGoogle.waitFor();
    assert.equal(await page.getByRole("button", { name: "Remove email sign-in" }).isVisible(), false);
    const asked = page.waitForEvent("dialog");
    // confirm() stops the page until it is answered, so a click awaited first
    // can wait for ever when the machine is busy.
    const clicked = removeGoogle.click();
    await (await asked).dismiss();
    await clicked;
    assert.equal(removals, 0);
    page.on("dialog", d => d.accept());
    removeError = "recent_signin_required";
    await removeGoogle.click();
    await page.getByRole("alert").filter({ hasText: "sign in again, then remove Google" }).waitFor();
    removeError = "internal_error";
    await removeGoogle.click();
    await page.getByRole("alert").filter({ hasText: "could not be removed" }).waitFor();
    assert.ok(await page.getByText("Linked sign-in methods: crypto wallet, Google.").isVisible());
    removeError = null;
    await removeGoogle.click();
    await page.getByText("Linked sign-in methods: crypto wallet.").waitFor();
    await page.getByText("Google sign-in was removed.").waitFor();
    assert.equal(await removeGoogle.isVisible(), false);
    // Sign out on every device: a failure is never shown as signed out.
    const everywhere = page.getByRole("button", { name: "Sign out on every device" });
    revokeFails = true;
    await everywhere.click();
    await page.getByRole("alert").filter({ hasText: "other devices may still be signed in" }).waitFor();
    assert.ok(await page.getByRole("heading", { name: "Your account" }).isVisible());
    revokeFails = false;
    await everywhere.click();
    await page.getByRole("heading", { name: "Sign in to your account" }).waitFor();
    // #1043: a session that ends while the page is open. The page stops saying
    // "signed in" and offers the sign-in methods, and signing in works from there.
    const ended = page.getByText("Your session has ended. Nothing you saved was deleted.");
    const exportLink = page.getByRole("button", { name: "Download my account data" });
    const endsWith = async (act) => {
      dead = false; signedIn = true; method = "wallet"; extra = { google: true };
      await page.goto(base + "/account/");
      await removeGoogle.waitFor();
      dead = true;
      await act();
      await ended.waitFor();
      assert.ok(await page.getByRole("heading", { name: "Sign in to your account" }).isVisible());
      assert.equal(await exportLink.isVisible(), false);
      assert.equal(await page.getByText("You are signed in.").isVisible(), false);
      assert.ok(await page.getByRole("button", { name: "Continue with Google" }).isEnabled());
      await page.waitForFunction(() => document.activeElement.id === "account-wallet", null, { timeout: 5000 });
    };
    const removalsBefore = removals;
    await endsWith(() => removeGoogle.click());
    assert.equal(removals, removalsBefore);
    await endsWith(() => exportLink.click());
    dead = false; signedIn = false; extra = {};
    await page.getByLabel("Email address").fill("analyst@example.test");
    await page.getByRole("button", { name: "Send sign-in code" }).click();
    await page.getByLabel("Eight-digit code from your email").fill("00001234");
    await page.getByRole("button", { name: "Verify and sign in" }).click();
    await page.getByText("You are signed in.").waitFor();
    assert.equal(await ended.isVisible(), false);

    // Settings: the prompt and the two buttons follow the session (#255, #1043).
    const settings = () => page.evaluate(() => ({
      prompt: !document.getElementById("ds-settings-signed-out").hidden,
      billing: !document.getElementById("ds-billing-portal-btn").disabled,
      signout: !document.getElementById("ds-signout-btn").disabled,
    }));
    const settingsBecome = async (want) => {
      await page.waitForFunction((on) => window.DefiAuth.isReady() && document.getElementById("ds-signout-btn").disabled === !on, want.signout, { timeout: 5000 }).catch(() => {});
      assert.deepEqual(await settings(), want);
    };
    const live = { prompt: false, billing: true, signout: true }, out = { prompt: true, billing: false, signout: false };
    await page.goto(base + "/dashboard/settings/");
    await settingsBecome(live);
    dead = true;
    await page.locator("#ds-billing-portal-btn").click();
    await settingsBecome(out);
    assert.equal(await page.locator("#ds-billing-portal-btn").innerText(), "Open billing portal");
    assert.deepEqual(portalAsked, { return_to: "settings" });
    dead = false; signedIn = true;
    await page.reload();
    await settingsBecome(live);
    // Signing out that fails is said, and the page stays signed in.
    for (const [fails, says] of [[500, "You were not signed out because of a problem on our side."], ["drop", "we can't tell whether you were signed out"]]) {
      logoutFails = fails;
      await page.locator("#ds-signout-btn").click();
      await page.locator("#ds-signout-status").filter({ hasText: says }).waitFor({ timeout: 5000 });
      await settingsBecome(live);
    }
    logoutFails = null;
    // Signing out reloads the page: read the buttons on the new one.
    await Promise.all([page.waitForEvent("load"), page.locator("#ds-signout-btn").click()]);
    await settingsBecome(out);
    assert.equal(signedIn, false);
    enabled = false;
    await page.goto(base + "/account/");
    await page.getByText("Google and email sign-in is currently unavailable.").waitFor();
    assert.ok(await page.getByRole("button", { name: "Continue with Google" }).isDisabled());
    assert.ok(await page.getByRole("button", { name: "Sign in with a crypto wallet" }).isVisible());
    assert.equal(await page.getByLabel("Email address").isVisible(), false);
    await page.getByRole("button", { name: "Sign in with a crypto wallet" }).click();
    const dialog = page.getByRole("dialog", { name: "Connect a wallet" });
    await dialog.waitFor();
    assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)));
    for (const key of ["Shift+Tab", "Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)));
    }
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement.id === "account-wallet");
    await page.getByRole("button", { name: "Sign in with a crypto wallet" }).click();
    await page.getByRole("button", { name: /Fixture Wallet Detected/ }).click();
    await page.getByText("Linked sign-in methods: crypto wallet.").waitFor();

    // The Coinbase in-app provider is legacy-injected alongside an EIP-6963 wallet.
    // The strict fixture signs hex bytes, on Base, only with the address it returned.
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    const chooseCoinbase = async (label = /^(Coinbase Wallet) (Detected|Last used)$/) => {
      await page.getByRole("button", { name: "Sign in with a crypto wallet" }).click();
      await dialog.getByRole("button", { name: label }).click();
    };
    await page.evaluate(() => { coinbaseFixture.chain = "0x14a34"; });
    await chooseCoinbase();
    await page.getByRole("alert").filter({ hasText: "Switch to Ethereum or Base" }).waitFor();
    assert.equal(await page.evaluate(() => coinbaseFixture.messages.length), 0);

    await page.evaluate(() => { coinbaseFixture.chain = "0x2105"; coinbaseFixture.nextChain = "0x1"; });
    await chooseCoinbase(/Auto-detect — Coinbase Wallet/);
    await page.getByRole("alert").filter({ hasText: "Your wallet changed networks" }).waitFor();
    assert.equal(await page.evaluate(() => coinbaseFixture.messages.length), 0);

    await page.evaluate(() => { coinbaseFixture.chain = "0x2105"; coinbaseFixture.decline = true; });
    await chooseCoinbase();
    await page.getByRole("alert").filter({ hasText: "The signature was declined" }).waitFor();
    assert.equal(coinbaseVerified, 0);
    // What to do next is back; "confirm the message" does not stand beside the error.
    assert.match(await page.locator("#account-status").innerText(), /^Choose a sign-in method\./);

    await page.evaluate(() => { coinbaseFixture.decline = false; });
    await chooseCoinbase(/Auto-detect — Coinbase Wallet/);
    await page.getByText("Linked sign-in methods: crypto wallet.").waitFor();
    assert.equal(coinbaseVerified, 1);
    assert.equal(coinbaseMessages[0], await page.evaluate(() => coinbaseFixture.messages.at(-1)));

    method = "email";
    await page.reload();
    await page.getByRole("button", { name: "Link a crypto wallet" }).click();
    await dialog.getByRole("button", { name: /^Coinbase Wallet Last used$/ }).click();
    await page.getByText(/Linked sign-in methods: crypto wallet, email/).waitFor();
    assert.equal(coinbaseMessages[1], await page.evaluate(() => coinbaseFixture.messages.at(-1)));
    assert.deepEqual(errors, []);
    console.log("  PASS  Coinbase on Base signs and links the same SIWE text sent for verification. Unsupported networks, network changes and cancellation recover without verifying.");
    console.log("  PASS  Email retry, walletless session, logout, Google return, research return, blocked external and look-alike returns, unavailable providers and provider-selected wallet sign-in");
    console.log("  PASS  A session that ends mid-task is said on the account and settings pages, and signing in again works; settings buttons follow the session");
    await dataAndFailures(browser, base);
  } finally {
    await context.close();
  }
};

// What the page says when something fails, the copy of the data and the
// deletion: every answer the Worker gives, and no answer at all.
async function dataAndFailures(browser, base) {
  const address = "0x1111111111111111111111111111111111111111";
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const w = {};
  const reset = (over) => Object.assign(w, { sub: null, signedIn: true, methods: 200, me: 200, identities: 200, remove: null, exported: { success: true, complete: true }, exportStatus: 200, byAddress: null, deletes: 0, held: null, tier: "pro", refuse: true, link: null, nonce: null }, over);
  await context.addInitScript((address) => {
    const provider = { async request({ method }) {
      if (method === "eth_requestAccounts") return [address];
      if (method === "eth_chainId") return "0x1";
      if (window.fixtureSigns) return "fixture-signature";
      throw Object.assign(new Error("User rejected the request."), { code: 4001 });
    } };
    window.addEventListener("eip6963:requestProvider", () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "test-wallet", rdns: "test.wallet", name: "Fixture Wallet" }, provider } })));
  }, address);
  await context.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== base) return route.abort();
    const reply = (status, json) => route.fulfill({ status, json });
    switch (url.pathname) {
      case "/api/auth/me":
        if (w.me !== 200) return reply(w.me, { success: false, error: "internal_error" });
        return w.signedIn ? reply(200, { success: true, user: { primary_wallet: address, email: "contact@example.test" }, subscription: w.tier && { tier: w.tier, ...w.sub } }) : reply(401, { success: false });
      case "/api/auth/methods": return w.methods === "drop" ? route.abort() : w.methods === 200 ? reply(200, { wallet: true, email: true, google: true }) : reply(w.methods, { success: false, error: "internal_error" });
      case "/api/auth/identities": return w.identities === 200 ? reply(200, { success: true, wallet: !w.link, google: false, email: Boolean(w.link), email_address: null }) : reply(w.identities, { success: false, error: "internal_error" });
      case "/api/wallets": return reply(200, { success: true, wallets: [] });
      case "/api/auth/nonce": return w.nonce ? reply(...w.nonce) : reply(200, { success: true, nonce: "fixtureNONCE" });
      case "/api/wallets/link": return reply(...w.link);
      case "/api/auth/email/start": return reply(503, { success: false, error: "email_unavailable" });
      case "/api/account/export":
        if (url.searchParams.has("address")) { w.asked = url.searchParams.get("address"); return w.byAddress ? reply(200, w.byAddress) : reply(429, { success: false, error: "rate_limited" }); }
        return reply(w.exportStatus, w.exported);
      case "/api/account/delete": {
        assert.equal(req.method(), "POST");
        w.deletes++;
        if (w.held) await w.held;
        const [status, body, gone] = w.answer;
        if (gone) w.signedIn = false;
        return status === "drop" ? route.abort() : reply(status, body);
      }
      default: return url.pathname.startsWith("/api/") ? reply(404, { success: false }) : route.continue();
    }
  });
  const alert = (text) => page.getByRole("alert").filter({ hasText: text });
  const said = async (text) => { await alert(text).waitFor({ timeout: 10_000 }); };
  const focused = (id) => page.waitForFunction((id) => document.activeElement.id === id, id, { timeout: 5000 });
  const status = page.locator("#account-status");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const open = async (over) => { reset(over); await page.goto(base + "/account/"); await page.waitForFunction(() => !/Checking/.test(document.getElementById("account-status").textContent)); };
  try {
    // Sign-in options that could not be loaded are not "switched off".
    for (const methods of [500, "drop"]) {
      await open({ signedIn: false, methods });
      await said("We could not load the sign-in options. Check your connection and try again.");
      assert.equal(await page.getByText("is currently unavailable").count(), 0);
      assert.equal(await button("Continue with Google").isVisible(), false);
      assert.ok(await button("Sign in with a crypto wallet").isVisible());
      await button("Try again").click();
      await focused("account-retry");
      await said("We could not load the sign-in options.");
      w.methods = 200;
      await button("Try again").click();
      await page.getByLabel("Email address").waitFor();
      assert.ok(await button("Continue with Google").isEnabled());
      assert.equal(await button("Try again").isVisible(), false);
      assert.equal(await page.evaluate(() => document.activeElement === document.body), false);
    }
    await open({ signedIn: false, me: 500 });
    await page.getByText("We could not check whether you are signed in.").waitFor();
    Object.assign(w, { me: 200, signedIn: true });
    await button("Try again").click();
    await page.getByText("You are signed in.").waitFor();
    await open({ identities: 500 });
    await said("We could not load your sign-in methods.");
    w.identities = 200;
    await button("Try again").click();
    await page.getByText("Linked sign-in methods: crypto wallet.").waitFor();

    // A refused signature: the instruction goes, the message is at the button.
    await open({ signedIn: false });
    await button("Sign in with a crypto wallet").click();
    await page.getByRole("button", { name: /Fixture Wallet Detected/ }).click();
    await said("The signature was declined. Try again and confirm it in your wallet.");
    assert.equal(await page.getByText("Confirm the message").count(), 0);
    assert.match(await status.innerText(), /^Choose a sign-in method\./);
    await focused("account-wallet");
    assert.equal(await page.evaluate(() => document.getElementById("account-wallet").nextElementSibling.id), "account-error");
    // A code that could not be sent is not blamed on what was typed.
    await page.getByLabel("Email address").fill("analyst@example.test");
    await button("Send sign-in code").click();
    await said("We could not send a code.");
    await focused("account-email");
    assert.equal(await page.getByLabel("Email address").getAttribute("aria-invalid"), null);
    assert.equal(await page.getByRole("alert").filter({ hasText: /./ }).count(), 1);

    // Signed out: a copy by address, and the way to delete.
    const wallet = page.getByLabel("Wallet address");
    await wallet.fill("0x1234");
    await button("Download records for this address").click();
    await said("Enter a full wallet address");
    await focused("account-address");
    assert.equal(await wallet.getAttribute("aria-invalid"), "true");
    assert.equal(w.asked, undefined);
    await wallet.fill(address);
    await button("Download records for this address").click();
    await said("Too many requests.");
    assert.equal(await wallet.getAttribute("aria-invalid"), null);
    for (const [tables, says] of [[{ health_scores: [] }, /^Your download has started\.$/], [{ health_scores: [], community_votes: { error: "x" } }, /some records could not be read and are missing/]]) {
      w.byAddress = { success: true, tables };
      const file = page.waitForEvent("download");
      await button("Download records for this address").click();
      assert.equal((await file).suggestedFilename(), `defiscoring-${address}.json`);
      assert.equal(w.asked, address);
      await page.waitForFunction((re) => new RegExp(re).test(document.getElementById("account-data-status").textContent), says.source);
      assert.equal(await page.getByRole("alert").filter({ hasText: /./ }).count(), 0);
    }
    assert.equal(await button("Delete my account and data").isVisible(), false);
    await page.getByRole("link", { name: "Sign in to delete your data" }).click();
    await focused("account-title");

    // Signed in: who, which plan, and one button for the copy.
    await open();
    assert.equal(await page.locator("#account-who").innerText(), "Account: 0x1111…1111");
    assert.equal(await page.locator("#account-plan").innerText(), "Plan: Pro. Manage your plan");
    assert.ok(await button("Add email sign-in").isVisible());
    assert.equal(await button("Send sign-in code").count(), 0);
    for (const [complete, says] of [[true, /^Your download has started\.$/], [false, /missing from the file/]]) {
      w.exported = { success: true, complete };
      const file = page.waitForEvent("download");
      await button("Download my account data").click();
      assert.equal((await file).suggestedFilename(), "defiscoring-account.json");
      await page.waitForFunction((re) => new RegExp(re).test(document.getElementById("account-data-status").textContent), says.source);
    }
    w.exportStatus = 500;
    await button("Download my account data").click();
    await said("Your account data could not be downloaded.");
    await open({ tier: null });
    assert.match(await page.locator("#account-plan").innerText(), /^Your plan could not be read\./);
    for (const [tier, sub, says] of [
      ["pro", { status: "incomplete" }, "Plan: Pro. The payment for this plan is not complete. Manage your plan"],
      ["pro", { status: "past_due" }, "Plan: Pro. Your last payment did not go through. Manage your plan"],
      ["free", { status: "past_due" }, "Plan: Free. Your last payment did not go through. Manage your plan"],
      ["plus", { status: "active", cancel_at_period_end: true, current_period_end: Date.UTC(2027, 0, 15, 12) }, "Plan: Plus. It runs until January 15, 2027 and will not renew. Manage your plan"],
      ["plus", { status: "active", cancel_at_period_end: true, current_period_end: null }, "Plan: Plus. It will not renew. Manage your plan"],
      ["free", { status: "canceled", cancel_at_period_end: true }, "Plan: Free. See plans"],
    ]) {
      await open({ tier, sub });
      assert.equal(await page.locator("#account-plan").innerText(), says);
    }

    // Deletion. Nothing is sent by opening, leaving or not confirming.
    const dialog = page.getByRole("dialog", { name: "Delete your account and data?" });
    const ask = async (answer, over) => {
      await open({ answer, ...over });
      await button("Delete my account and data").click();
      await dialog.waitFor();
    };
    const confirm = async () => { await page.getByLabel("I understand that this cannot be undone.").check(); await button("Delete permanently").click(); };
    await ask([200, { success: true }, true]);
    await focused("account-delete-heading");
    await button("Delete permanently").click();
    assert.equal(w.deletes, 0);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await focused("account-delete");
    await button("Delete my account and data").click();
    assert.equal(await page.getByLabel("I understand that this cannot be undone.").isChecked(), false);
    await button("Keep my account").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(w.deletes, 0);

    // Sent once, however often it is pressed, and not left half-way.
    let release;
    await ask([200, { success: true }, true], { held: new Promise((done) => { release = done; }) });
    await confirm();
    // Forced: it is marked as disabled, and a real finger can still press it.
    await page.getByRole("button", { name: "Deleting…" }).click({ force: true });
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await button("Keep my account").click({ force: true });
    assert.ok(await dialog.isVisible());
    release();
    await page.getByText("Your account and its data were deleted. You have been signed out.").waitFor();
    assert.equal(w.deletes, 1);
    assert.equal(await dialog.isVisible(), false);
    await focused("account-title");
    assert.ok(await page.getByRole("heading", { name: "Sign in to your account" }).isVisible());
    assert.ok(await page.getByRole("link", { name: "Sign in to delete your data" }).isVisible());

    // Refused, failed or unclear: the dialog stays and nothing is called deleted.
    const refused = [
      [409, { success: false, error: "subscription_active", message: "This account has a paid subscription, so nothing was deleted." }, "so nothing was deleted. Open the Pricing page"],
      [409, { success: false, error: "last_owner", message: "This account is the only owner, so nothing was deleted." }, "the only owner"],
      [503, { success: false, error: "owner_check_unavailable", message: "Your account could not be checked, so nothing was deleted. Try again later." }, "could not be checked"],
      [503, { success: false, error: "wallets_unavailable" }, "so nothing was deleted. Try again later."],
      [429, { success: false, error: "rate_limited" }, "nothing was deleted. Wait a minute"],
      [207, { success: false, deleted: {}, errors: { account_risk: "delete_query_failed" } }, "Your account was not deleted, but some saved reports may be gone. You are still signed in."],
      [500, { success: false, error: "internal_error" }, "Your account still exists, but some of its data may be gone."],
      ["drop", null, "Your account still exists, but some of its data may be gone."],
    ];
    for (const [code, body, says] of refused) {
      await ask([code, body]);
      await confirm();
      await said(says);
      assert.ok(await dialog.isVisible(), says);
      await focused("account-delete-go");
      assert.equal(w.deletes, 1, says);
      assert.equal(await page.getByText(/were deleted/).count(), 0, says);
      assert.equal(await page.getByText(body && body.error || "\u0000", { exact: false }).count(), 0, says);
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => !document.getElementById("account-error").textContent);
    // No answer, and none about the session either.
    await ask(["drop", null]);
    w.me = 500;
    await confirm();
    await said("we do not know whether your data was deleted");
    // Signed out by it, with something left: never "deleted".
    for (const [answer, says] of [
      [[207, { success: false, deleted: { users: 1 }, errors: { health_scores: "delete_query_failed" } }, true], "Only part of your data was deleted"],
      [["drop", null, true], "we cannot say whether everything was deleted"],
    ]) {
      await ask(answer);
      await confirm();
      await said(says);
      assert.equal(await dialog.isVisible(), false);
      assert.equal(await alert(says).getByRole("link", { name: /^privacy@/ }).isVisible(), true);
      assert.ok(await page.getByRole("heading", { name: "Sign in to your account" }).isVisible());
      assert.equal(await page.getByText(/were deleted/).count(), 0);
    }
    // Linking a wallet: a signature that is not accepted is not an ended session.
    const no = (status, error, reason) => [status, { success: false, error, ...(reason ? { reason } : {}) }];
    const link = async (over) => {
      await open({ link: no(500, "internal_error"), ...over });
      await page.evaluate(() => { window.fixtureSigns = true; window.DefiWallet.disconnect(); });
      await button("Link a crypto wallet").click();
      await page.getByRole("button", { name: /Fixture Wallet Detected/ }).click();
    };
    await link({ link: no(401, "signature_address_mismatch") });
    await said("The signature was not accepted, so the wallet was not linked. You are still signed in.");
    await focused("account-wallet");
    assert.equal(await status.textContent(), "You are signed in.");
    assert.equal(await page.evaluate(() => window.DefiAuth.isSessionExpired()), false);
    assert.ok(await button("Sign out").isVisible());
    for (const [tier, says] of [["pro", "Your Pro plan includes 3 linked wallets and you have 3, so nothing was linked. Unlink one in the dashboard's wallet menu to make room."],
      ["free", "Your Free plan includes 1 linked wallet and you have 1, so nothing was linked. Choose a larger plan to link more."]]) {
      const n = tier === "pro" ? 3 : 1;
      await link({ link: [402, { success: false, error: "wallet_limit_reached", current: n, limit: n, current_tier: tier, upgrade_url: "/pricing/" }] });
      await said(says);
      assert.equal(await alert(says).getByRole("link", { name: "See plans" }).getAttribute("href"), "/pricing/");
      await focused("account-wallet");
    }
    await link({ link: no(403, "recent_signin_required") });
    await said("Sign out and sign in again with your existing method before linking another.");
    await link({ nonce: no(403, "recent_signin_required") });
    await said("Sign out and sign in again with your existing method before linking another.");
    await link({ link: no(401, "unauthorized", "session_hmac_key_unset") });
    await said("The wallet was not linked. Try again or choose another method.");
    for (const over of [{ link: no(401, "unauthorized", "session_not_found_or_expired") }, { nonce: no(401, "unauthorized", "no_session_cookie") }]) {
      await link(over);
      await page.getByText("Your session has ended. Nothing you saved was deleted.").waitFor();
      await focused("account-wallet");
    }
    // The session ended in the meantime.
    await ask([401, { success: false, error: "unauthorized" }]);
    await confirm();
    await page.getByText("Your session has ended. Nothing you saved was deleted.").waitFor();
    assert.equal(await dialog.isVisible(), false);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 640 });
      await ask([200, { success: true }, true]);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.getElementById("account-delete-dialog").scrollWidth <= document.getElementById("account-delete-dialog").clientWidth), `the dialog fits ${width}px`);
    }
    assert.deepEqual(errors, []);
    console.log("  PASS  Failures stand at the field or button, options that did not load can be asked for again, and a copy of the data can be downloaded signed in or by address");
    console.log("  PASS  Deletion is confirmed, sent once, and described as the answer says: complete, refused, stopped, partial, unanswered, session ended");
  } finally {
    await context.close();
  }
}
