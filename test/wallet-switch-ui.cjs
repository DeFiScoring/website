// Two wallet extensions in one browser: only the one the person picked may
// change the active address (#845). Synthetic providers, no external traffic.
const assert = require("node:assert/strict");

module.exports = async function walletSwitchCases(browser, base) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const A = "0x" + "a1".repeat(20), A2 = "0x" + "a2".repeat(20), B = "0x" + "b1".repeat(20), B2 = "0x" + "b2".repeat(20);
  await context.addInitScript(([a, b]) => {
    const wallet = (uuid, name, address) => {
      const on = {};
      const provider = {
        refuse: false,
        async request({ method }) {
          if (method !== "eth_requestAccounts") throw new Error("unexpected_wallet_request");
          if (provider.refuse) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
          return [address];
        },
        on(event, fn) { (on[event] = on[event] || []).push(fn); },
        say(event, value) { (on[event] || []).forEach((fn) => fn(value)); },
      };
      return { info: { uuid, name, rdns: "test." + uuid }, provider };
    };
    window.__a = wallet("first", "First Wallet", a);
    window.__b = wallet("second", "Second Wallet", b);
    const quiet = sessionStorage.getItem("quiet"); // the first wallet does not announce itself
    if (quiet) window.__a.provider.isCoinbaseWallet = window.__a.provider.isCoinbaseBrowser = true;
    window.ethereum = window.__a.provider; // the older way: one extension owns this name
    window.addEventListener("eip6963:requestProvider", () => {
      for (const detail of quiet ? [window.__b] : [window.__a, window.__b]) window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
    });
  }, [A, B]);
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname.startsWith("/api/")) return route.fulfill({ status: 401, json: { success: false } });
    return route.continue();
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.goto(base + "/account/");
    const active = () => page.evaluate(() => ({ address: window.DefiWallet.address, kept: localStorage.getItem("defi.wallet") }));
    const is = async (address, message) => assert.deepEqual(await active(), { address, kept: address }, message);
    const say = (which, event, value) => page.evaluate(([w, e, v]) => window[w].provider.say(e, v), [which, event, value]);
    const dialog = page.getByRole("dialog", { name: "Connect a wallet" });
    const pick = async (name) => {
      await page.evaluate(() => { window.DefiWallet.connect(); });
      await dialog.waitFor();
      await dialog.getByRole("button", { name }).click();
    };

    await pick(/First Wallet Detected/);
    await dialog.waitFor({ state: "hidden" });
    await is(A, "the first wallet is connected");
    await say("__a", "accountsChanged", [A2]);
    await is(A2, "its account change is followed");

    // A refused prompt in the second wallet says so and keeps the first one.
    await page.evaluate(() => { window.__b.provider.refuse = true; });
    await pick(/Second Wallet Detected/);
    await page.getByText("Connection cancelled or rejected.").waitFor();
    await is(A2, "a refused prompt keeps the earlier wallet");
    await page.evaluate(() => { window.__b.provider.refuse = false; });
    await dialog.getByRole("button", { name: /Second Wallet Detected/ }).click();
    await dialog.waitFor({ state: "hidden" });
    await is(B, "the second wallet is connected");

    // The wallet that is no longer in use changes nothing.
    await say("__a", "accountsChanged", [A]);
    await is(B, "an account change in the first wallet is not taken over");
    await say("__a", "accountsChanged", []);
    await say("__a", "disconnect");
    await is(B, "closing the first wallet does not disconnect the second");
    await say("__b", "accountsChanged", [B2]);
    await is(B2, "the second wallet is followed");

    // After a reload the picked wallet is still the one that is followed and asked to sign.
    await page.reload();
    await is(B2, "the address is kept over a reload");
    await say("__a", "accountsChanged", [A]);
    await is(B2, "after a reload the first wallet still changes nothing");
    assert.equal(await page.evaluate(() => window.DefiWallet.selectedProvider === window.__b.provider), true, "after a reload the picked wallet signs");
    await say("__b", "accountsChanged", [B]);
    await is(B, "after a reload the second wallet is followed");
    // Refusing the other wallet and reloading keeps the picked one too.
    await page.evaluate(() => { window.__a.provider.refuse = true; });
    await pick(/First Wallet Detected/);
    await page.getByText("Connection cancelled or rejected.").waitFor();
    await page.reload();
    assert.equal(await page.evaluate(() => window.DefiWallet.selectedProvider === window.__b.provider), true, "a refused prompt does not change the picked wallet");
    await is(B, "and the address stays");

    // Back to the first one: it is followed again, and answers once.
    await pick(/First Wallet Detected/);
    await dialog.waitFor({ state: "hidden" });
    await page.evaluate(() => { window.__n = 0; document.addEventListener("defi:wallet-changed", () => { window.__n++; }); });
    await say("__a", "accountsChanged", [A2]);
    await is(A2, "the first wallet is followed again");
    assert.equal(await page.evaluate(() => window.__n), 1, "one change is announced once");
    await say("__b", "disconnect");
    await is(A2, "the second wallet no longer changes anything");
    await say("__a", "disconnect");
    await is(null, "a disconnect of the wallet in use is followed");
    // A wallet that never announces itself, like the Coinbase in-app browser, keeps its
    // name and is still followed after a reload, also when another one is refused.
    await page.evaluate(() => sessionStorage.setItem("quiet", "1"));
    await page.reload();
    await pick(/^Coinbase Wallet Detected$/);
    await dialog.waitFor({ state: "hidden" });
    await is(A, "the quiet wallet is connected");
    await page.evaluate(() => { window.__b.provider.refuse = true; });
    await pick(/Second Wallet Detected/);
    await page.getByText("Connection cancelled or rejected.").waitFor();
    await page.reload();
    assert.equal(await page.evaluate(() => localStorage.getItem("defi.wallet.providerRdns")), "com.coinbase.wallet", "its name is kept");
    await is(A, "its address is kept");
    await say("__a", "accountsChanged", [A2]);
    await is(A2, "it is followed after a reload");
    await pick(/^Coinbase Wallet Last used$/);
    await dialog.waitFor({ state: "hidden" });
    // Picking an announced wallet after it replaces the name.
    await pick(/Second Wallet Detected/);
    await dialog.waitFor({ state: "hidden" });
    await page.reload();
    assert.equal(await page.evaluate(() => localStorage.getItem("defi.wallet.providerRdns")), "test.second", "the announced wallet's name replaces it");
    await say("__a", "accountsChanged", [A]);
    await is(B, "and the quiet wallet no longer changes anything");
    assert.deepEqual(errors, []);
    console.log("  PASS  Two wallets in one browser: only the picked one changes the address, and a refused prompt keeps the earlier one");
  } finally { await context.close(); }
};
