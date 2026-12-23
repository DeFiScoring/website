const assert = require('node:assert/strict');
const { once } = require('node:events');
const { existsSync } = require('node:fs');
const { readFile } = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '../../../..');
const fixture = '/docs/design/issue-713/model-comparison/index.html';
const capture = process.argv.includes('--capture');
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
const browserPath = process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
const allowed = new Set([
  fixture,
  '/assets/css/tokens.css',
  '/worker/lib/model-compare.js',
  '/worker/lib/loan-health.js',
  '/worker/lib/pi-hash.js',
  '/node_modules/@noble/hashes/sha2.js',
  '/node_modules/@noble/hashes/utils.js',
  '/node_modules/@noble/hashes/_md.js',
  '/node_modules/@noble/hashes/_u64.js',
]);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!allowed.has(url.pathname)) {
    res.writeHead(404).end();
    return;
  }
  const file = path.join(root, url.pathname.slice(1));
  try {
    const content = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] }).end(content);
  } catch {
    res.writeHead(404).end();
  }
});

async function visible(page, selector) {
  await page.locator(selector).waitFor({ state: 'visible' });
}

async function runReady(page) {
  await page.click('#run');
  await page.locator('#results article').first().waitFor();
}

async function frame(page, name) {
  if (capture) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(__dirname, 'evidence', name + '.png'), animations: 'disabled' });
  }
}

async function noOverflow(page) {
  const widths = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  assert.ok(widths[0] <= widths[1], `document overflow ${widths.join(' > ')}`);
}

async function axe(page) {
  await page.addScriptTag({ path: require.resolve('axe-core') });
  const violations = await page.evaluate(async () => (await window.axe.run({
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
  })).violations.map(({ id, nodes }) => [id, nodes.map((node) => node.target.join(' '))]));
  assert.deepEqual(violations, []);
}

async function main() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
  const blocked = [];
  const browserErrors = [];
  async function open(width, height, state = '') {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce', deviceScaleFactor: 1 });
    page.setDefaultTimeout(8000);
    page.on('pageerror', (error) => browserErrors.push(error.message));
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin && allowed.has(url.pathname)) return route.continue();
      blocked.push(url.href);
      return route.abort();
    });
    await page.goto(origin + fixture + state);
    return page;
  }
  try {
    for (const [width, height] of [[320, 568], [360, 800], [375, 812], [390, 844], [430, 932], [768, 1024], [1440, 900]]) {
      const page = await open(width, height);
      await visible(page, '#results article:first-child');
      await noOverflow(page);
      assert.ok((await page.locator('#run').boundingBox()).height >= 44);
      assert.ok((await page.locator('#run').boundingBox()).width >= 44);
      assert.equal(await page.locator('#usage').innerText(), 'Inference calls: 0');
      assert.match(await page.locator('#results').innerText(), /2\.78×.*\$6,400\.00/s);
      if (width === 320) await frame(page, 'F3-Reflow-320');
      if (width === 390) await frame(page, 'F3-Phone-390');
      if (width === 1440) {
        await frame(page, 'F3-Desktop-1440');
        await axe(page);
      }
      console.log(`PASS reflow, primary touch target and deterministic results at ${width}×${height}`);
      await page.close();
    }

    const phone = await open(390, 844);
    await visible(phone, '#results article:first-child');
    await phone.keyboard.press('Tab');
    assert.equal(await phone.locator(':focus').innerText(), 'Skip to content');
    await phone.keyboard.press('Enter');
    assert.equal(await phone.locator(':focus').getAttribute('id'), 'main');
    await phone.keyboard.press('Tab');
    assert.equal(await phone.locator(':focus').innerText(), 'Portfolio');
    await phone.keyboard.press('Enter');
    await phone.waitForFunction(() => document.activeElement.id === 'entry');
    assert.equal(await phone.locator(':focus').getAttribute('id'), 'entry');
    await phone.keyboard.press('Enter');
    await phone.waitForFunction(() => document.activeElement.id === 'workbench-heading');
    for (const expected of ['First model', 'Second model', 'Scenario', 'Run calculations']) {
      await phone.keyboard.press('Tab');
      const focused = phone.locator(':focus');
      const name = await focused.evaluate((el) => el.labels?.[0]?.textContent ?? el.textContent);
      assert.equal(name.trim(), expected);
    }
    assert.equal(await phone.locator('#run').evaluate((el) => getComputedStyle(el).outlineStyle), 'solid');
    await phone.keyboard.press('Enter');
    await visible(phone, '#interrupt');
    assert.equal(await phone.locator(':focus').getAttribute('id'), 'interrupt');
    assert.equal(await phone.locator('#results').getAttribute('aria-busy'), 'true');
    await phone.keyboard.press('Enter');
    assert.match(await phone.locator('#status').innerText(), /Run interrupted/);
    assert.equal(await phone.locator(':focus').getAttribute('id'), 'run');
    await frame(phone, 'F3-Interrupted-390');
    await phone.keyboard.press('Enter');
    await visible(phone, '#results article:first-child');
    assert.match(await phone.locator('#status').innerText(), /^Comparable/);
    await phone.locator('#result-panel').evaluate((panel) => panel.scrollIntoView({ block: 'start' }));
    await frame(phone, 'F3-Results-390');

    await phone.locator('#position-detail summary').click();
    assert.match(await phone.locator('#position-detail').innerText(), /P-02\s+Unvalued\s+Oracle price missing/);
    assert.match(await phone.locator('#position-detail').innerText(), /P-03\s+Excluded\s+Unsupported chain/);
    await phone.locator('#ranking summary').click();
    assert.match(await phone.locator('#ranking-explanation').innerText(), /Example A has higher baseline LTV\. Example B has the larger stressed shortfall/);
    await phone.click('#pin');
    await phone.keyboard.press('Enter');
    await phone.waitForFunction(() => document.activeElement.id === 'report-heading');
    const first = await phone.locator('#versions li').first().innerText();
    assert.match(first, /Version 1/);
    await phone.click('#report-return');
    await phone.waitForFunction(() => document.activeElement.id === 'open-report');
    await phone.selectOption('#model-b', 'flow_adjusted_return');
    await runReady(phone);
    assert.match(await phone.locator('#results').innerText(), /0\.9397%.*\$500 external contribution/s);
    await phone.click('#pin');
    await phone.click('#open-report');
    await visible(phone, '#report-heading');
    assert.equal(await phone.locator('#versions li').count(), 2);
    assert.equal(await phone.locator('#versions li').first().innerText(), first);
    await frame(phone, 'F3-Report-390');
    await phone.click('#report-return');
    await phone.selectOption('#model-b', 'conditional_tail');
    await runReady(phone);
    assert.match(await phone.locator('#results').innerText(), /Conditional tail requires 250 returns\. This fixture has 31\./);
    assert.equal(await phone.locator('#pin').isDisabled(), true);
    for (const metric of ['exposure', 'drawdown_hist', 'liquidity_by_size']) {
      await phone.selectOption('#model-b', metric);
      await runReady(phone);
      assert.match(await phone.locator('#status').innerText(), /^Comparable/);
      assert.equal(await phone.locator('#usage').innerText(), 'Inference calls: 0');
    }
    await phone.locator('#workbench .crumbs a').click();
    await phone.waitForFunction(() => document.activeElement.id === 'entry');
    await phone.close();
    console.log('PASS keyboard entry, focus ring, interruption/retry, ranking and evidence tables, all seven models, immutable pin and return');

    const basis = await open(390, 844, '?fixture=basis#workbench');
    assert.match(await basis.locator('#status').innerText(), /price basis differs/);
    assert.equal(await basis.locator('#results article').count(), 0);
    assert.equal(await basis.locator('#pin').isDisabled(), true);
    await basis.locator('#result-panel').evaluate((panel) => panel.scrollIntoView({ block: 'start' }));
    await frame(basis, 'F3-Incompatible-390');
    await basis.locator('.fixtures summary').click();
    await basis.selectOption('#fixture', 'empty');
    await basis.click('#run');
    await basis.waitForFunction(() => document.getElementById('status').textContent.includes('No admitted positions'));
    await basis.selectOption('#fixture', 'normal');
    await runReady(basis);
    assert.match(await basis.locator('#status').innerText(), /^Comparable/);
    await basis.selectOption('#role', 'viewer');
    await visible(basis, '#denied-heading');
    assert.equal(await basis.locator('#workbench-body').isHidden(), true);
    assert.equal(await basis.locator('#results article').count(), 0);
    await basis.close();

    const denied = await open(390, 844, '?role=viewer#report');
    await visible(denied, '#denied-heading');
    assert.equal(await denied.locator('#report').isHidden(), true);
    assert.equal(await denied.locator('#workbench-body').isHidden(), true);
    await frame(denied, 'F3-Denied-390');
    await axe(denied);
    await denied.click('#denied-return');
    await visible(denied, '#portfolio-denied');
    assert.equal(await denied.locator('#portfolio-book').isHidden(), true);
    await denied.close();
    console.log('PASS incompatible and empty evidence, recovery, access loss, denied deep link and safe return');

    const zoom = await open(320, 568);
    await visible(zoom, '#results article:first-child');
    await zoom.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await noOverflow(zoom);
    assert.equal(await zoom.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), true);
    assert.deepEqual(blocked, []);
    assert.deepEqual(browserErrors, []);
    console.log('PASS simulated 200% text at 320, reduced-motion setting, automated WCAG A/AA scan and local-only network');
    await zoom.close();
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => server.close());
