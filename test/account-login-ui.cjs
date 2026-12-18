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
    switch (url.pathname) {
      case "/api/auth/me":
        return signedIn
          ? reply(200, { success: true, user: { primary_wallet: null }, subscription: { tier: "free" } })
          : reply(401, { success: false });
      case "/api/auth/identities":
        return reply(200, { success: true, [method]: true });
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
    await page.getByRole("button", { name: "Sign out" }).click();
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
    signedIn = false;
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
  } finally {
    await context.close();
  }
};
