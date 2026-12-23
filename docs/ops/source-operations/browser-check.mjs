import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

const root = new URL("../../../", import.meta.url);
const fixture = "/docs/ops/source-operations/";
const files = new Set([
  fixture + "index.html", fixture + "view.js", fixture + "rehearsal.js",
  "/docs/decisions/cloudflare-network-admission.json", "/docs/ops/node-activation.md",
  "/assets/js/pro/admin-console.js", "/assets/js/pro/admin-roles.js",
  "/worker/lib/network-admission.js", "/worker/lib/permissions.js", "/worker/lib/chain/fork-recovery.js",
]);
const types = { html: "text/html", js: "text/javascript", json: "application/json", md: "text/plain" };
const server = createServer(async (request, response) => {
  const path = request.url === fixture ? fixture + "index.html" : request.url;
  if (request.method !== "GET" || !files.has(path)) {
    response.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(new URL("." + path, root));
    response.writeHead(200, { "Content-Type": types[path.split(".").at(-1)] }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
if (process.argv.includes("--serve")) {
  console.log("Local rehearsal " + origin + fixture);
} else {
  let browser;
  try {
    browser = await chromium.launch();
    for (const width of [320, 390, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const outside = [];
      await page.route("**/*", route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        outside.push(route.request().url());
        return route.abort();
      });
      await page.goto(origin + fixture);
      const status = message => page.getByRole("status").filter({ hasText: message }).waitFor();
      const field = value => page.locator("#incident dd").filter({ hasText: value }).waitFor();
      await status("Incident loaded.");
      assert.equal(await page.locator("#production tbody tr").count(), 25);
      assert.equal(await page.locator("#tests li").count(), 2);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement.textContent), "Skip to content");
      await page.keyboard.press("Enter");
      assert.equal(await page.evaluate(() => document.activeElement.id), "main");
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement.textContent), "Activation runbook");
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement.name), "incident");
      await page.getByRole("button", { name: "Acknowledge" }).click();
      await status("Action recorded.");
      const freeze = page.getByRole("button", { name: "Freeze", includeHidden: true });
      assert.equal(await freeze.isVisible(), width === 1440);
      if (width === 1440) {
        const role = page.getByLabel("Fixture role");
        const elevation = page.getByLabel("Fixture elevation");
        await freeze.click();
        await status("This role cannot perform");
        await role.selectOption("owner");
        await elevation.selectOption("expired");
        await freeze.click();
        await status("The simulated elevation expired");
        await elevation.selectOption("fresh");
        await freeze.click();
        await status("Action recorded.");
        await page.getByRole("button", { name: "Replay affected range" }).click();
        await field(/^replayed$/);
        await role.selectOption("reviewer");
        await page.getByRole("button", { name: "Review checksum" }).click();
        await field(/^reviewed$/);
        await page.getByRole("button", { name: "Resume fixture publication" }).click();
        await field(/^closed$/);
        await page.locator('select[name="incident"]').selectOption("gap");
        await page.getByRole("button", { name: "Load incident" }).click();
        await status("Incident loaded.");
        await freeze.click();
        await field(/^frozen$/);
        await page.getByRole("button", { name: "Replay affected range" }).click();
        await status("The range still has a gap");
        await field(/^withheld$/);
      }
      assert.deepEqual(outside, []);
      console.log("PASS Chromium source operations at " + width + "px");
      await page.close();
    }
  } finally {
    await browser?.close();
    server.close();
  }
}
