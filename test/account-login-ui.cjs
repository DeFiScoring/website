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
  let googleFails = false, signOutFails = false;
  let dead = false; // the session ended: data calls answer 401
  let extra = {}, removals = 0, removeError = null, revokeFails = false;
  const address = "0x1111111111111111111111111111111111111111";
  await context.addInitScript(address => {
    const detail = {
      info: { uuid: "test-wallet", rdns: "test.wallet", name: "Fixture Wallet" },
      provider: {
        async request({ method, params }) {
          if (method === "eth_requestAccounts") return [address];
          if (method === "personal_sign" && params[1] === address && params[0].includes("Nonce: fixtureNONCE")) return "fixture-signature";
          throw new Error("unexpected_wallet_request");
        },
      },
    };
    window.addEventListener("eip6963:requestProvider", () => {
      window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
    });
  }, address);
  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== base) return route.abort();
    const reply = (status, json) => route.fulfill({ status, json });
    if (dead && /^\/api\/(account|billing|wallets|keys|auth\/(me|identities))/.test(url.pathname)) return reply(401, { success: false, error: "unauthorized" });
    switch (url.pathname) {
      case "/api/auth/me":
        return signedIn
          ? reply(200, { success: true, user: { primary_wallet: null }, subscription: { tier: "free" } })
          : reply(401, { success: false });
      case "/api/auth/identities":
        return reply(200, { success: true, [method]: true, ...extra });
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
      case "/api/auth/nonce":
        assert.equal(url.searchParams.get("address"), address);
        return reply(200, { success: true, nonce: "fixtureNONCE" });
      case "/api/auth/verify":
        assert.equal(req.postDataJSON().signature, "fixture-signature");
        method = "wallet";
        signedIn = true;
        return reply(200, { success: true });
      case "/api/auth/logout":
        if (signOutFails) return reply(503, { success: false, error: "sign_out_failed" });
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
    await page.getByRole("alert").filter({ hasText: "could not be verified" }).waitFor();
    await input.fill("00001234");
    await page.getByRole("button", { name: "Verify and sign in" }).click();
    await page.getByText("Linked sign-in methods: email.").waitFor();
    assert.equal(new URL(page.url()).origin, base);
    assert.ok(await page.getByRole("button", { name: "Link a crypto wallet" }).isVisible());
    assert.ok(await page.getByRole("button", { name: "Link a Google account" }).isVisible());
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("button", { name: "Continue with Google" }).waitFor();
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
    // after a Google attempt that failed, and only for an address that has one.
    const comesBack = page.locator("#account-return");
    const line = plan => `After you sign in you will return to checkout for ${plan}.`;
    for (const [next, says] of [
      ["/pricing/?checkout=pro", line("Pro")],
      ["/pricing/?checkout=plus", line("Plus")],
      ["/pricing/", null],
      ["/pricing/?checkout=enterprise", null],
      ["/pricing/?checkout=constructor", null],
      ["/dashboard/?checkout=pro", null],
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
    const exportLink = page.getByRole("link", { name: "Download profile, sign-in methods and linked wallets" });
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
    dead = false; signedIn = true;
    await page.reload();
    await settingsBecome(live);
    // A sign-out the server could not finish says so, and can be tried again.
    signOutFails = true;
    await page.locator("#ds-signout-btn").click();
    await page.getByText("Sign-out did not finish, so you are still signed in here. Try again.").waitFor();
    await settingsBecome(live);
    signOutFails = false;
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
    assert.deepEqual(errors, []);
    console.log("  PASS  Email retry, walletless session, logout, Google return, research return, blocked external and look-alike returns, unavailable providers and provider-selected wallet sign-in");
    console.log("  PASS  A session that ends mid-task is said on the account and settings pages, and signing in again works; settings buttons follow the session");
  } finally {
    await context.close();
  }
};
