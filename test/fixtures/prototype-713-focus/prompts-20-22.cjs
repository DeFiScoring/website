// Keyboard check for finding D14: node D.focus.cjs <repository root>
// Each line presses the named buttons with Enter and says where focus landed after the last one.
const { chromium } = require("playwright");
const path = require("path");
const { pathToFileURL } = require("url");
const root = path.resolve(process.argv[2] || ".");
const H = require(path.join(root, "test/browser-harness.cjs"));
const back = "css=#dc-root button:has-text('Settings') >> nth=0";
const B = [
  ["I20Phone", "", 390, ["Send a sign-in code"], "h20"],
  ["I20Phone", "", 390, ["Send a sign-in code", { fill: "input", to: "246810" }, "Continue"], "h20"],
  ["I20Phone", "", 390, ["Send a sign-in code", { fill: "input", to: "246810" }, "Continue", "Not now, continue"], "h20"],
  ["I20Settings", "scenario=list", 390, ["css=#dc-root li button:has-text('Consent receipts')"], "h20s"],
  ["I20Settings", "scenario=list", 390, ["css=#dc-root li button:has-text('Consent receipts')", back], "sec20-consent"],
  ["I20Settings", "scenario=consent", 390, ["Withdraw consent"], "rc20-w-CR-201"],
  ["I20Settings", "scenario=wallets", 390, ["Stop watching"], "lw20"],
  ["I20Settings", "scenario=seats", 390, ["Revoke invitation"], "rv20"],
  ["I20Settings", "scenario=seats", 390, ["Revoke invitation", { key: "Escape" }], "rm20-INV-33"],
  ["I20Settings", "scenario=seats", 390, ["Revoke invitation", { key: "Tab" }, { key: "Tab" }, { key: "Tab" }], "in rv20"],
  ["I20Settings", "scenario=seats", 390, ["Revoke invitation", "Revoke INV-33"], "mg20"],
  ["G22Phone", "scenario=healthy", 390, ["css=#dc-root button:has-text('Revoke now') >> nth=0"], "cf22"],
  ["G22Phone", "scenario=healthy", 390, ["css=#dc-root button:has-text('Revoke now') >> nth=0", "Revoke Key A"], "mg22"],
  ["G22Phone", "scenario=rotating", 390, ["Revoke the old key now"], "cf22"],
  ["G22Phone", "scenario=failed", 390, ["Retry evt_sbx_0412"], "mg22"],
  ["B21Phone", "scenario=none", 390, ["Request an institutional trial"], "tf"],
  ["K4CSetupDesk", "", 1440, ["css=#dc-root nav[aria-label='Client books'] button:nth-child(2)", { select: "External AI", to: "Off" }, "Save M-3"], "k4cmsg"],
  ["I20Settings", "scenario=list", 390, ["css=#sec20-changes", back], "sec20-changes"],
  ["B21Phone", "scenario=cancel", 390, ["Undo cancellation"], "st21"],
  ["B21Desk", "role=analyst", 1440, ["Ask a billing admin"], "nbm"],
  ["G22Desk", "", 1440, ["Ask for a quota change"], "said"],
  ["G22Desk", "", 1440, ["Send a fixture test event"], "said"],
  ["K4CPlansDevPhone", "", 390, ["Request change to Plus"], "said"],
  ["K4CSettingsPhone", "", 390, ["Invites", "Withdraw invite"], "said"],
];
(async () => {
  const b = await chromium.launch(H.chromiumLaunchOptions());
  const c = await b.newContext();
  await c.route(/^https?:/, (r) => r.abort());
  let bad = 0;
  for (const [board, q, w, steps, want] of B) {
    const p = await c.newPage();
    p.setDefaultTimeout(3000);
    await p.setViewportSize({ width: w, height: 844 });
    let got;
    try {
      await p.goto(pathToFileURL(path.join(root, "prototype/713/pass3/" + board + ".html")).href + (q ? "?" + q : ""));
      for (const s of steps) {
        if (s.fill) { await p.locator("#dc-root " + s.fill).first().fill(s.to); continue; }
        if (s.select) { await p.getByLabel(s.select, { exact: true }).first().selectOption(s.to); continue; }
        if (s.key) { await p.keyboard.press(s.key); await p.waitForTimeout(30); continue; }
        const t = s.startsWith("css=") ? p.locator(s.slice(4)) : p.getByRole("button", { name: s, exact: true }).first();
        await t.focus();
        await p.keyboard.press("Enter");
        await p.waitForTimeout(60);
      }
      got = await p.evaluate((x) => { const a = document.activeElement; const m = /^in (.*)/.exec(x); if (m) { const d = document.getElementById(m[1]); return d && d.contains(a) && a !== document.body ? x : a.tagName + "#" + a.id; } return a === document.body ? "BODY" : x === "said" && /status|alert/.test(a.getAttribute("role")) || x === "said" && /^H[1-3]$/.test(a.tagName) ? x : a.id || a.tagName; }, want);
    } catch (e) { got = "step failed: " + e.message.split("\n")[0]; }
    const ok = got === want;
    if (!ok) bad++;
    console.log((ok ? "PASS " : "FAIL ") + board + " " + q + " > " + steps.map((s) => s.fill ? "type " + s.to : s.key || (s.select && "choose " + s.to) || s.replace(/^css=.*has-text\('(.*?)'\).*/, "$1")).join(" > ") + " | focus: " + got + (ok ? "" : ", wanted " + want));
    await p.close();
  }
  await b.close();
  console.log(bad ? bad + " failed" : "all passed");
  process.exitCode = bad ? 1 : 0;
})();
