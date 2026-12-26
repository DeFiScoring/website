import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startSandbox } from '../developer-sandbox.mjs';

const { server, url } = await startSandbox();
let browser;
try {
  const executablePath = process.env.CHROMIUM_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : {});
  for (const width of [320, 390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const requested = [];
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
    await page.getByLabel('Fixture member has permission').uncheck();
    await run('rating', 401);
    await page.getByLabel('Fixture member has permission').check();
    await page.getByRole('button', { name: 'Revoke selected key' }).click();
    await run('rating', 401);
    assert.equal(requested.every((value) => value.startsWith(url)), true, 'the page makes no external request');
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    await page.close();
    console.log(`PASS ${width}px fixture sandbox and key lifecycle`);
  }
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
