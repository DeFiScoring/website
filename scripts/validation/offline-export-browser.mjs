// #833 browser verification for #870. All fixtures and files stay local.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import axe from "axe-core";
import { chromium } from "playwright";
import harness from "../../test/browser-harness.cjs";
import { readPacket } from "../offline-reader.mjs";
import { startConnectionsPreview } from "./connections-preview.mjs";

const route = "/connections/own-agent/offline-export/";
const evidence = new URL("../../docs/design/issue-713/connections/own-agent/offline-export/evidence/", import.meta.url);
const write = process.argv.includes("--write");
const checks = [], frames = [], external = [];
const preview = await startConnectionsPreview();
const check = (label, value) => { assert.ok(value, label); checks.push(label); console.log("✓ " + label); };
const reflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const button = (page, name) => page.getByRole("button", { name, exact: true });
let browser;
try {
  browser = await chromium.launch(harness.chromiumLaunchOptions());
  if (write) await mkdir(evidence, { recursive: true });
  async function open(width, height, path = route) {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    await context.route("**/*", (intercept) => {
      if (new URL(intercept.request().url()).origin === preview.url) return intercept.continue();
      external.push(new URL(intercept.request().url()).origin);
      return intercept.abort();
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.clock.setFixedTime(new Date("2026-12-17T12:00:00Z"));
    await page.goto(preview.url + path);
    return { page, context, errors };
  }
  async function frame(page, name) {
    frames.push({ file: name + ".png", viewport: page.viewportSize(), route: new URL(page.url()).pathname + new URL(page.url()).search });
    if (write) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: fileURLToPath(new URL(name + ".png", evidence)), animations: "disabled" });
    }
  }
  async function audit(page) {
    await page.evaluate(axe.source);
    return page.evaluate(async () => (await window.axe.run({ runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] })).violations.map((v) => v.id));
  }

  const desktop = await open(1440, 900, "/connections/own-agent/");
  const { page } = desktop;
  await page.getByRole("link", { name: "Review packet fields or verify a file" }).click();
  check("The desktop-agent export panel opens the optional local JSON workflow", new URL(page.url()).pathname === route);
  await page.keyboard.press("Tab");
  check("The first keyboard stop is the export and verification skip link",
    await page.evaluate(() => document.activeElement.textContent === "Skip to export and verification"));
  await page.keyboard.press("Enter");
  await button(page, "Review offline export").focus();
  await page.keyboard.press("Enter");
  await button(page, "Download JSON").waitFor();
  check("The review shows the approved book, revision and recall warning, and focuses confirmation",
    await page.getByText("North", { exact: true }).isVisible() && await page.getByText("pr-north-2", { exact: true }).isVisible()
    && await page.getByText(/Copies already exported cannot be recalled/).isVisible()
    && await page.evaluate(() => document.activeElement.textContent === "Download JSON" && getComputedStyle(document.activeElement).outlineStyle === "solid"));
  await page.getByText("Fields in the packet", { exact: true }).click();
  check("Preview lists private and authentication exclusions", await page.getByText(/Excluded: client identifiers, internal notes, wallet addresses and authentication material/).isVisible());
  await page.getByText("Fields in the packet", { exact: true }).click();
  await frame(page, "desktop-review-1440");
  await button(page, "Download JSON").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.getByText("Export cancelled.", { exact: true }).waitFor();
  check("Keyboard cancel returns focus to review", await page.evaluate(() => document.activeElement.textContent === "Review offline export"));
  await button(page, "Review offline export").click();
  const downloading = page.waitForEvent("download");
  await button(page, "Download JSON").click();
  const chunks = [];
  for await (const chunk of await (await downloading).createReadStream()) chunks.push(chunk);
  const json = Buffer.concat(chunks);
  const replay = readPacket(json.toString(), { now: Date.parse("2026-12-17T12:00:00Z") });
  check("Actual downloaded JSON matches the isolated CLI reader on North", replay.matches_published && replay.revision === "pr-north-2"
    && replay.recomputed.subtotal_usd === "18000.00" && replay.recomputed.linked_return_pct === "1.4764");
  await page.getByLabel("Choose a JSON packet").setInputFiles({ name: "north.json", mimeType: "application/json", buffer: json });
  await page.getByText("Checksum passed. Issuer unverified.").waitFor();
  check("Reading the downloaded file locally shows the four required facts and no current-status claim",
    await page.getByText("USD 18000.00", { exact: true }).isVisible() && await page.getByText(/HF 0.8000 · USD 500.00 deficit/).isVisible()
    && await page.getByText("1.4764%", { exact: true }).isVisible() && await page.getByText("H-04", { exact: true }).isVisible()
    && await page.getByText("Historical snapshot", { exact: true }).isVisible() && await page.getByText(/Current status is unknown offline/).isVisible());
  await frame(page, "desktop-verified-1440");
  const resultAxe = await audit(page);
  check("Verified desktop view returned no axe WCAG A/AA violations " + JSON.stringify(resultAxe), !resultAxe.length);

  await page.getByText("Try a synthetic file", { exact: true }).click();
  await button(page, "Changed file").click();
  await page.getByText(/Checksum failed/).waitFor();
  check("A changed file clears the previous figures", !(await page.getByText("USD 18000.00", { exact: true }).count()));
  await frame(page, "desktop-changed-file-1440");
  await button(page, "Unknown version").click();
  await page.getByText(/Unknown packet version/).waitFor();
  check("A different schema is shown separately from checksum failure", !(await page.getByText(/Checksum failed/).count()));
  await button(page, "Expired").click();
  await page.getByText("Expired snapshot", { exact: true }).waitFor();
  check("Expired data remains explicitly dated and reports unknown current status", await page.getByText(/Current status is unknown offline/).isVisible());
  await frame(page, "desktop-expired-1440");
  await page.getByRole("link", { name: "Connect my own agent", exact: false }).click();
  check("Return path goes back to the agent screen without a page error", new URL(page.url()).pathname === "/connections/own-agent/" && !desktop.errors.length);
  await desktop.context.close();

  for (const [width, height] of [[320, 568], [360, 800], [375, 812], [390, 844], [430, 932], [768, 1024], [1440, 900]]) {
    const view = await open(width, height);
    await button(view.page, "Review offline export").waitFor();
    check(`Export and file chooser reflow at ${width}×${height}`, await reflow(view.page) && !view.errors.length);
    if (width === 320) {
      await frame(view.page, "phone-reflow-320");
      await view.page.evaluate(() => document.documentElement.style.fontSize = "200%");
      check("320px at 200% text size preserves reflow", await reflow(view.page));
    }
    if (width === 390) {
      await frame(view.page, "phone-export-390");
      const phoneAxe = await audit(view.page);
      check("Phone export returned no axe WCAG A/AA violations " + JSON.stringify(phoneAxe), !phoneAxe.length);
    }
    await view.context.close();
  }

  for (const scenario of ["denied", "withdrawn", "source_restricted"]) {
    const view = await open(1440, 900, route + "?scenario=" + scenario);
    let downloads = 0;
    view.page.on("download", () => downloads++);
    if (scenario === "withdrawn") {
      await button(view.page, "Review offline export").click();
      await button(view.page, "Download JSON").click();
      await view.page.getByText(/The export policy changed after review/).waitFor();
      await frame(view.page, "desktop-withdrawn-1440");
    }
    check(`${scenario} provides no download and leaves local file verification available`,
      downloads === 0 && !(await button(view.page, "Review offline export").count()) && await view.page.getByLabel("Choose a JSON packet").isVisible());
    await view.context.close();
  }
  check("No external browser requests were attempted", external.length === 0);
  if (write) await writeFile(new URL("results.json", evidence), JSON.stringify({
    issue: 870, release_gate: 833, route, entry: "/connections/own-agent/", return: "/connections/own-agent/",
    tested_on: new Date().toISOString().slice(0, 10), engine: "Chromium " + browser.version(),
    role: "synthetic Pro owner", entitlement: "personal JSON export and permitted book sources", frames, checks,
    reviewer: null, released: false, unrun: ["iOS Safari", "Android Chrome", "Assistive technology", "Live portfolio authorization", "Issuer verification"],
  }, null, 2) + "\n");
  console.log(`\n${checks.length} browser checks passed.`);
} finally {
  await browser?.close();
  await preview.close();
}
