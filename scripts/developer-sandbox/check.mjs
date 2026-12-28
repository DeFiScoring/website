import assert from 'node:assert/strict';
// The walk-through in Chromium at 320, 390 and 1,440 px.
//   node scripts/developer-sandbox/check.mjs            the local command's page
//   SITE_DIR=<build> node scripts/developer-sandbox/check.mjs
//     /developers/sandbox/ of a site build with developer_sandbox on, under the
//     site's own response policy. --shots <dir> saves a picture per width.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';
import { findCredentials } from '../../worker/lib/dev-keys.js';
import { SECURITY_HEADERS } from '../../worker/lib/edge-headers.js';
import { startSandbox } from '../developer-sandbox.mjs';

async function serveBuild(dir) {
  const types = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8' };
  const server = createServer(async (request, response) => {
    const name = /^\/developers\/sandbox\/(sandbox\.(?:css|js))?$/.exec(request.url);
    if (!name) { response.writeHead(404); response.end(); return; }
    const file = name[1] ?? 'index.html';
    const body = await readFile(path.join(dir, 'developers', 'sandbox', file));
    response.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': types[file.split('.').pop()] });
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/developers/sandbox/` };
}

const axe = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null;
const { server, url } = process.env.SITE_DIR ? await serveBuild(process.env.SITE_DIR) : await startSandbox();
let browser;
try {
  const executablePath = process.env.CHROMIUM_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : {});
  for (const width of [320, 390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const requested = [];
    const said = [];
    page.on('console', (message) => said.push(message.text()));
    page.on('pageerror', (error) => said.push(`error ${error.message}`));
    await page.route('**/*', (route) => {
      const request = route.request();
      requested.push(request.url());
      return request.url().startsWith(url) && request.method() === 'GET' ? route.continue() : route.abort();
    });
    await page.goto(url);
    const result = page.locator('#result-status');
    const scenario = page.getByLabel('Fixture scenario');
    const resultBody = page.getByLabel('JSON response');
    const run = async (name, code) => {
      await scenario.selectOption(name);
      await page.getByRole('button', { name: 'Run fixture request' }).click();
      await result.getByText(new RegExp(`HTTP ${code}(?: |$)`)).waitFor();
      return JSON.parse(await resultBody.textContent());
    };

    await page.getByRole('button', { name: 'Prepare key' }).focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.getByRole('button', { name: 'Confirm key' }).evaluate((el) => el === document.activeElement), true);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await page.getByText('Key creation cancelled.').waitFor();
    await run('rating', 401);
    assert.match(await page.locator('.notice').textContent(), /invented/);
    assert.equal(await page.locator('.op').count(), 3, 'every operation is in the catalog');
    await page.evaluate(axe);
    const { violations } = await page.evaluate(() => window.axe.run(document));
    assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes[0].target}`), [], `${width}px axe`);
    if (shots) await page.screenshot({ path: path.join(shots, `sandbox-${width}.png`), fullPage: true });
    await page.getByRole('button', { name: 'Prepare key' }).click();
    await page.getByRole('button', { name: 'Confirm key' }).click();
    assert.equal((await run('rating', 200)).rating.value, '68.25');
    assert.equal((await run('unavailable', 200)).rating.value, null);
    assert.equal((await run('evidence', 200)).id, 'ev_0000000000000104');
    assert.equal((await run('stress', 200)).health_factor.value, '1.0625');
    assert.equal((await run('stale', 503)).error.code, 'stale');
    assert.equal((await run('denied', 403)).error.code, 'denied_book');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}px request and response wrap`);

    await page.getByRole('button', { name: 'Rotate key' }).click();
    await page.getByLabel('Use previous key').check();
    await run('rating', 200);
    await page.getByRole('button', { name: 'End fixture overlap' }).click();
    await run('rating', 401);
    await page.getByLabel('Use previous key').uncheck();
    await page.getByRole('button', { name: 'Show key once' }).click();
    assert.equal(await page.locator('#credential').isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Show key once' }).count(), 0);
    await run('rating', 200);
    assert.equal(await page.locator('#credential').textContent(), '');
    // Six reads across both keys: rotation does not hand out a fresh allowance.
    assert.equal((await run('rating', 429)).error.code, 'quota_exhausted');
    assert.match(await page.locator('#days').textContent(), /not recorded/, 'a day without a record is not shown as 0');
    await page.getByLabel('Fixture member has permission').uncheck();
    await run('rating', 401);
    await page.getByLabel('Fixture member has permission').check();
    await page.getByRole('button', { name: 'Revoke selected key' }).click();
    await run('rating', 401);
    assert.equal(requested.every((value) => value.startsWith(url)), true, 'the page makes no external request');
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    await page.getByText('Show the client').click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}px client wraps`);
    assert.equal(page.url(), url, 'the address holds nothing from the session');
    assert.deepEqual(said, [], 'no script error and nothing logged');
    assert.deepEqual(findCredentials(await page.content()), [], 'no key is left in the page');
    await page.close();
    console.log(`PASS ${width}px fixture sandbox and key lifecycle`);
  }
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
