// #833 browser evidence for #869. The only listener belongs to the local
// fixture preview, never to the desktop reference client.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import axe from "axe-core";
import { chromium } from "playwright";
import harness from "../../test/browser-harness.cjs";
import { readPacket } from "../offline-reader.mjs";
import { startConnectionsPreview } from "./connections-preview.mjs";

const directory = new URL("../../docs/design/issue-713/connections/own-agent/evidence/", import.meta.url);
const route = "/connections/own-agent/";
const write = process.argv.includes("--write");
const checks = [], frames = [], external = [];
const check = (label, value) => { assert.ok(value, label); checks.push(label); console.log("✓ " + label); };
const preview = await startConnectionsPreview();
let browser;
try {
  browser = await chromium.launch(harness.chromiumLaunchOptions());
  if (write) await mkdir(directory, { recursive: true });
  const open = async (width, height, path = route) => {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    await context.route("**/*", (r) => {
      if (new URL(r.request().url()).origin === preview.url) return r.continue();
      external.push(new URL(r.request().url()).origin);
      return r.abort();
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(preview.url + path);
    return { page, context, errors };
  };
  const frame = async (page, name, top = true) => {
    frames.push({ file: name + ".png", viewport: page.viewportSize(), path: new URL(page.url()).pathname + new URL(page.url()).search });
    if (!write) return;
    if (top) await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: fileURLToPath(new URL(name + ".png", directory)), animations: "disabled" });
  };
  const button = (page, name) => page.getByRole("button", { name, exact: true });
  const reflow = (page) => page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth);
  const audit = async (page) => {
    await page.evaluate(axe.source);
    return page.evaluate(async () => (await window.axe.run({ runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] })).violations.map((v) => v.id));
  };

  const desktop = await open(1440, 900, "/connections/");
  const { page } = desktop;
  await page.getByRole("link", { name: "Connect my own agent" }).click();
  check("The Connections page enters the desktop-agent route", new URL(page.url()).pathname === route);
  await page.keyboard.press("Tab");
  check("First focus is a keyboard skip link", await page.evaluate(() => document.activeElement.textContent === "Skip to desktop agent setup"));
  await page.keyboard.press("Enter");
  await button(page, "Review desktop access").focus();
  await page.keyboard.press("Enter");
  await button(page, "Approve fixture grant").waitFor();
  check("Focus moves to approval with a visible ring", await page.evaluate(() =>
    document.activeElement.textContent === "Approve fixture grant" && getComputedStyle(document.activeElement).outlineStyle === "solid"));
  await page.getByText("Exact outgoing fields", { exact: true }).click();
  check("Consent names North, its pinned revision and explicit flow fields",
    await page.locator("#setup").getByText("pr-north-2", { exact: true }).isVisible()
    && await page.getByText("items[].tx_ref", { exact: true }).isVisible());
  await page.getByText("Exact outgoing fields", { exact: true }).click();
  await frame(page, "desktop-consent-1440");
  await button(page, "Approve fixture grant").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.getByText("Cancelled. No grant was issued.").waitFor();
  check("Keyboard cancellation returns focus and leaves history empty", await page.evaluate(() => document.activeElement.textContent === "Review desktop access")
    && await page.getByText("Read attempts appear here.").isVisible());
  await button(page, "Review desktop access").click();
  await button(page, "Approve fixture grant").click();
  await button(page, "Run compatibility check").click();
  await page.getByText("Read check passed", { exact: true }).waitFor();
  check("Compatibility check returns one alias, five flows and the expected stress result",
    await page.locator("#results").getByText("North", { exact: true }).isVisible()
    && await page.locator("#results").getByText("5", { exact: true }).isVisible()
    && await page.getByText("W1 · 1.2500 → 1.0625").isVisible());
  check("The four reads used six data units and zero hosted tokens",
    await page.locator("#setup").getByText("6", { exact: true }).isVisible() && await page.locator("#setup").getByText("0", { exact: true }).isVisible());
  await frame(page, "desktop-read-1440");
  await page.locator("#results-title").evaluate((heading) => heading.scrollIntoView({ block: "center" }));
  await frame(page, "desktop-result-1440", false);
  const desktopAxe = await audit(page);
  check("Desktop axe WCAG A/AA scan returned no violations " + JSON.stringify(desktopAxe), desktopAxe.length === 0);
  await button(page, "Check denied book").click();
  await page.getByText("Different book denied. Zero fields disclosed.").waitFor();
  check("A different book records zero fields in its history entry", await page.getByText("0 fields · denied", { exact: true }).isVisible());
  await button(page, "Simulate network loss").click();
  await page.locator("#results").getByText(/Network unavailable/).waitFor();
  check("Network loss removes the previous numeric results and offers recovery", !(await page.getByText("W1 · 1.2500 → 1.0625").count())
    && await button(page, "Restore network").isVisible());
  await frame(page, "desktop-network-loss-1440");

  await button(page, "Review offline export").click();
  await page.getByText(/Exported copies cannot be recalled/).waitFor();
  const download = page.waitForEvent("download");
  await button(page, "Download JSON").click();
  const file = await download;
  const chunks = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  const offline = readPacket(Buffer.concat(chunks).toString(), { now: Date.parse("2026-12-17") });
  check("Downloaded offline file verifies without network or an assistant grant read",
    offline.state === "checksum_ok" && offline.recomputed.subtotal_usd === "18000.00" && offline.revision === "pr-north-2");
  await button(page, "Restore network").click();
  await button(page, "Revoke grant").click();
  await button(page, "Confirm revoke").click();
  await button(page, "Verify revoked read").click();
  await page.locator("#results").getByText(/Grant revoked/).waitFor();
  check("Next read after revoke discloses zero fields", await page.getByText("0 fields · revoked", { exact: true }).isVisible());
  await page.getByRole("link", { name: "Connections", exact: false }).filter({ hasText: "← Connections" }).click();
  check("Return goes back to Connections without an uncaught page error", new URL(page.url()).pathname === "/connections/" && desktop.errors.length === 0);
  await desktop.context.close();

  for (const [width, height] of [[320, 568], [360, 800], [375, 812], [390, 844], [430, 932], [768, 1024], [1440, 900]]) {
    const view = await open(width, height);
    await button(view.page, "Review desktop access").waitFor();
    check(`Reflow and visible setup at ${width}×${height}`, await reflow(view.page) && view.errors.length === 0);
    if (width === 320) {
      await frame(view.page, "phone-reflow-320");
      await view.page.evaluate(() => document.documentElement.style.fontSize = "200%");
      check("320 CSS px with 200% text still reflows", await reflow(view.page));
    }
    if (width === 390) {
      await frame(view.page, "phone-setup-390");
      const phoneAxe = await audit(view.page);
      check("Phone axe WCAG A/AA scan returned no violations " + JSON.stringify(phoneAxe), phoneAxe.length === 0);
    }
    await view.context.close();
  }

  for (const [scenario, allowed] of [["strict", true], ["strict_no_export", false]]) {
    const view = await open(1440, 900, route + "?scenario=" + scenario);
    await view.page.getByText("Your organization does not allow external assistants.").waitFor();
    check(`${scenario} suppresses the grant action and obeys the separate file entitlement`,
      !(await button(view.page, "Review desktop access").count()) && ((await button(view.page, "Review offline export").count()) === 1) === allowed);
    if (!allowed) await frame(view.page, "desktop-strict-1440");
    await view.context.close();
  }

  for (const [scenario, text] of [["unsupported", "Protocol revision unsupported."],
    ["stale", "The pinned evidence is stale."], ["evidence_missing", "Approved evidence is unavailable."]]) {
    const view = await open(1440, 900, route + "?scenario=" + scenario);
    await button(view.page, "Review desktop access").click();
    await button(view.page, "Approve fixture grant").click();
    if (scenario !== "unsupported") await button(view.page, "Run compatibility check").click();
    await view.page.locator(scenario === "unsupported" ? "#feedback" : "#results").getByText(text, { exact: false }).waitFor();
    check(`${scenario} shows a recoverable state without numeric portfolio results`, !(await view.page.getByText("Read check passed", { exact: true }).count())
      && await button(view.page, "Review offline export").isVisible());
    await view.context.close();
  }

  check("No external browser requests were attempted", external.length === 0);
  if (write) await writeFile(new URL("results.json", directory), JSON.stringify({
    issue: 869, release_gate: 833, coverage: ["U089", "U090", "U091", "U092"], route, entry: "/connections/", return: "/connections/",
    entitlement: "synthetic Pro owner; strict organization; independent file permission", engine: "Chromium " + browser.version(),
    tested_on: new Date().toISOString().slice(0, 10), frames, checks, reviewer: null, released: false,
    unrun: ["Real iOS Safari", "Real Android Chrome", "Assistive-technology session", "LM Studio and native OAuth", "Local inference", "Reviewer sign-off"],
  }, null, 2) + "\n");
  console.log(`\n${checks.length} browser checks passed.`);
} finally {
  await browser?.close();
  await preview.close();
}
