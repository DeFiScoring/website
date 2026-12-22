// #833 browser evidence for the simulated #868 Connections route.
// Run with --write to refresh redacted frames and the result record.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import axe from "axe-core";
import { chromium } from "playwright";
import harness from "../../test/browser-harness.cjs";
import { startConnectionsPreview } from "./connections-preview.mjs";

const evidence = new URL("../../docs/design/issue-713/connections/evidence/", import.meta.url);
const write = process.argv.includes("--write");
const checks = [], frames = [], externalRequests = [];
const check = (description, actual) => { assert.ok(actual, description); checks.push(description); console.log("✓ " + description); };
const preview = await startConnectionsPreview();
let browser;
try {
  browser = await chromium.launch(harness.chromiumLaunchOptions());
  if (write) await mkdir(evidence, { recursive: true });
  async function open(width, height, path = "/connections/") {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    await context.route("**/*", (route) => {
      if (new URL(route.request().url()).origin === preview.url) return route.continue();
      externalRequests.push(new URL(route.request().url()).origin);
      return route.abort();
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(preview.url + path);
    return { page, context, errors };
  }
  async function capture(page, name) {
    frames.push({ file: name + ".png", viewport: page.viewportSize(), route: new URL(page.url()).pathname + new URL(page.url()).search });
    if (write) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: fileURLToPath(new URL(name + ".png", evidence)), animations: "disabled" });
    }
  }
  async function reflow(page) {
    return page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  }
  async function audit(page) {
    // Inject the local axe bundle via Playwright. The candidate makes no
    // request for a third-party script or service.
    await page.evaluate(axe.source);
    return page.evaluate(async () => {
      const { violations } = await window.axe.run({ runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] });
      return violations.map(({ id, nodes }) => ({ id, nodes: nodes.map((node) => node.target) }));
    });
  }

  const desktop = await open(1440, 900, "/");
  const { page } = desktop;
  await page.getByRole("link", { name: "Connections", exact: true }).click();
  await page.getByRole("heading", { name: "Connections", exact: true }).waitFor();
  await page.keyboard.press("Tab");
  check("Entry starts at a visible skip link", await page.evaluate(() => document.activeElement.textContent === "Skip to connections"));
  await page.keyboard.press("Enter");
  const chat = page.locator("#chatgpt"), claude = page.locator("#claude");
  const choose = (host) => host.getByLabel("Data to share").selectOption("portfolio");
  const review = (host) => host.getByRole("button", { name: "Review permissions" });
  const approve = (host) => host.getByRole("button", { name: "Approve mock connection" });
  check("Public ratings are the default on first entry", await chat.getByLabel("Data to share").inputValue() === "public"
    && await claude.getByLabel("Data to share").inputValue() === "public");
  await choose(chat);
  await review(chat).focus();
  await page.keyboard.press("Enter");
  await approve(chat).waitFor();
  check("The keyboard moves to approval after review and keeps a visible focus ring", await page.evaluate(() =>
    document.activeElement.textContent === "Approve mock connection" && getComputedStyle(document.activeElement).outlineStyle === "solid"));
  await chat.getByText("Exact outgoing fields", { exact: true }).click();
  check("Consent exposes recipient-specific paths and names the approved revision", await chat.getByText("holdings[].value_usd", { exact: true }).isVisible()
    && await chat.getByText("pr-north-2", { exact: true }).isVisible());
  await chat.getByText("Exact outgoing fields", { exact: true }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  check("Both consent actions fit in the desktop viewport", await chat.locator("[data-action=approve], [data-action=cancel]")
    .evaluateAll((buttons) => buttons.length === 2 && buttons.every((button) => button.getBoundingClientRect().bottom <= innerHeight)));
  await capture(page, "desktop-consent-1440");
  await approve(chat).focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await chat.getByText("Cancelled. No connection or disclosure was created.").waitFor();
  check("Keyboard cancellation restores focus and records no receipt", await page.evaluate(() => document.activeElement.textContent === "Review permissions")
    && await page.locator("#receipts .receipt").count() === 0);

  for (const host of [chat, claude]) {
    await choose(host);
    await review(host).click();
    await approve(host).click();
    await host.getByRole("button", { name: "Run stress and source check" }).click();
    await host.getByText("1.2500 → 1.0625", { exact: true }).waitFor();
    check("Fixture stress and source disagreement match the web facts for " + await host.locator("h3").innerText(),
      await host.getByText("src_price_fixture: USD 2500.00").isVisible()
      && await host.getByText("src_price_alt: USD 2440.00").isVisible());
  }
  check("Each recipient has distinct receipts and grant quota for two successful reads",
    (await page.locator("#receipts .receipt").count()) === 4 && (await page.getByText("Units used on this grant", { exact: true }).count()) === 2);
  await claude.getByRole("button", { name: "Test a denied read" }).click();
  await claude.getByText("Different book denied. Zero fields disclosed.").waitFor();
  check("A denied read records zero disclosure", (await page.getByText("0 fields disclosed", { exact: true }).count()) === 1);
  await claude.getByRole("button", { name: "Disconnect", exact: true }).click();
  await claude.getByRole("button", { name: "Confirm disconnect" }).click();
  await claude.getByRole("button", { name: "Check revoked access" }).click();
  await claude.getByText("Revoked access denied. Zero fields disclosed.").waitFor();
  check("A revoked Claude grant is denied and the independent ChatGPT grant remains active",
    await chat.getByRole("button", { name: "Run stress and source check" }).isVisible());
  await capture(page, "desktop-denied-1440");
  await claude.getByRole("button", { name: "Review reconnect" }).click();
  await approve(claude).click();
  await claude.getByText("Mock connection active.").waitFor();
  check("Reconnect requires new consent and starts a fresh counter", await claude.getByText("0", { exact: true }).isVisible());
  const desktopAudit = await audit(page);
  check("Desktop axe WCAG A/AA scan has no violations " + JSON.stringify(desktopAudit), desktopAudit.length === 0);
  check("Desktop actions generated no uncaught page errors", desktop.errors.length === 0);
  await page.getByRole("link", { name: "Prototype home" }).click();
  check("Return route leads back to the fixture entry point", new URL(page.url()).pathname === "/");
  await desktop.context.close();

  for (const [width, height] of [[320, 568], [360, 800], [375, 812], [390, 844], [430, 932], [768, 1024], [1440, 900]]) {
    const view = await open(width, height);
    await view.page.getByText(width <= 430 ? "Mobile setup unverified" : "Fixture verified · real host unverified").first().waitFor();
    check(`No horizontal overflow at ${width}×${height}`, await reflow(view.page));
    if (width === 390) {
      check("Mobile gives an eligible-device handoff without an approval path",
        (await view.page.getByText(/Use an eligible web or desktop client/).count()) === 2
        && (await view.page.getByRole("button", { name: "Review permissions" }).count()) === 0);
      const mobileAudit = await audit(view.page);
      check("Phone axe WCAG A/AA scan has no violations " + JSON.stringify(mobileAudit), mobileAudit.length === 0);
      await capture(view.page, "phone-handoff-390");
    }
    if (width === 320) {
      await capture(view.page, "phone-reflow-320");
      await view.page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      check("At 320 CSS pixels, 200% text size reflows and keeps the handoff visible", await reflow(view.page)
        && await view.page.getByText(/Use an eligible web or desktop client/).first().isVisible());
    }
    check(`No uncaught page errors at ${width}px`, view.errors.length === 0);
    await view.context.close();
  }

  for (const [scenario, message, actions] of [
    ["strict", "Your organization does not allow external assistants.", 0],
    ["workspace", "The host workspace has disabled custom connectors.", 1],
    ["restricted", "This client can only preview public ratings.", 2],
  ]) {
    const view = await open(1440, 900, "/connections/?scenario=" + scenario);
    await view.page.getByText(message, { exact: true }).first().waitFor();
    check(`${scenario} fixture shows the correct restriction and leaves ${actions} review actions`,
      (await view.page.getByRole("button", { name: "Review permissions" }).count()) === actions
      && (scenario !== "restricted" || (await view.page.getByRole("option", { name: /Book North/ }).count()) === 0));
    if (scenario === "strict") await capture(view.page, "desktop-strict-1440");
    await view.context.close();
  }

  const stale = await open(1440, 900, "/connections/?scenario=stale");
  const staleHost = stale.page.locator("#chatgpt");
  await choose(staleHost);
  await review(staleHost).click();
  await approve(staleHost).click();
  await staleHost.getByRole("button", { name: "Run stress and source check" }).click();
  await staleHost.getByText(/Evidence is stale/).waitFor();
  check("Stale evidence withholds values and gives a recovery instruction", (await staleHost.getByText("1.2500 → 1.0625").count()) === 0);
  await capture(stale.page, "desktop-stale-1440");
  await stale.context.close();
  const interrupted = await open(1440, 900, "/connections/?scenario=interrupted");
  const retryHost = interrupted.page.locator("#claude");
  await review(retryHost).click();
  await approve(retryHost).click();
  await retryHost.getByText("Authorization interrupted. Review permissions to retry.").waitFor();
  check("An interrupted authorization leaves no receipt and returns focus to review",
    (await interrupted.page.locator("#receipts .receipt").count()) === 0
    && await interrupted.page.evaluate(() => document.activeElement.textContent === "Review permissions"));
  await capture(interrupted.page, "desktop-interrupted-1440");
  await review(retryHost).click();
  await approve(retryHost).click();
  await retryHost.getByText("Mock connection active.").waitFor();
  check("A fresh review recovers after authorization is interrupted", await retryHost.getByRole("button", { name: "Read public rating" }).isVisible());
  await interrupted.context.close();

  const desktopClient = await open(1440, 900, "/connections/?platform=desktop");
  await desktopClient.page.locator("#claude").getByText("Qualification details").click();
  check("Claude's desktop interface is explicitly labeled as a remote model",
    await desktopClient.page.getByText(/remote .*a desktop interface/).isVisible()
    && await desktopClient.page.locator("#chatgpt").getByText("Host setup unverified").isVisible());
  await desktopClient.context.close();
  check("No external browser requests were attempted", externalRequests.length === 0);
  if (write) await writeFile(new URL("results.json", evidence), JSON.stringify({
    schema: "connections-fixture-evidence/1", issue: 868, release_gate: 833,
    engine: "Chromium " + browser.version(), tested_on: new Date().toISOString().slice(0, 10), route: "/connections/", flag: "loopback_fixture_only",
    fixture: "test/fixtures/portfolio/host-connections.mjs",
    entry: "/", return: "/", coverage: ["U087", "U088", "U090", "U091", "U092"],
    roles: ["pro_owner", "restricted_client"], entitlement: "synthetic", reviewer: null, released: false,
    viewports: [320, 360, 375, 390, 430, 768, 1440], frames, checks,
    unrun: ["Real iOS Safari", "Real Android Chrome", "Assistive-technology session", "Real hosted accounts and workspace policy", "Reviewer sign-off"],
  }, null, 2) + "\n");
  console.log(`\n${checks.length} browser checks passed.`);
} finally {
  await browser?.close();
  await preview.close();
}
