// #865 browser journeys use the actual unpublished Studio bundle and synthetic services.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { buildAnalysisStudio } from '../scripts/analysis-studio-preview.mjs';
import { pinToDraft, insertNarrative, renderStudio } from '../assets/js/pro/analysis-studio-view.js';

const { chromiumLaunchOptions } = createRequire(import.meta.url)('./browser-harness.cjs');
const dir = await mkdtemp(join(tmpdir(), 'analysis-studio-'));
await buildAnalysisStudio(dir);
const types = { 'index.html': 'text/html', 'studio.js': 'text/javascript', 'studio.css': 'text/css', 'tokens.css': 'text/css' };
const server = createServer(async (req, res) => {
  const file = basename(new URL(req.url, 'http://localhost').pathname) || 'index.html';
  if (!Object.hasOwn(types, file)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[file], 'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'none'" });
  res.end(await readFile(join(dir, file)));
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}`;
const frames = process.env.ANALYSIS_STUDIO_FRAMES;
if (frames) await mkdir(frames, { recursive: true });
const storage = 'analysis-studio-fixture/1';
const data = (page) => page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)) ?? { stats: { starts: 0, quotes: 0, status: 0, cancels: 0 } }, storage);
const press = (page, action) => page.locator(`main [data-action="${action}"]`).click();
const mode = (page, id) => page.locator(`main [data-action="mode"][data-value="${id}"]`).click();
const snap = (page, name) => frames && page.screenshot({ path: resolve(frames, `${name}.png`), animations: 'disabled' });
const bounds = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const visible = (page, text) => page.getByText(text, { exact: false }).first().waitFor({ state: 'visible' });
const quote = async (page) => { await mode(page, 'hosted'); await press(page, 'get-quote'); };
const start = async (page) => { await quote(page); await press(page, 'start-hosted'); };
const finish = async (page) => { await press(page, 'check-status'); await press(page, 'check-status'); };
let pass = 0, fail = 0;
async function check(name, action) {
  try { await action(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.error(`  ✗ ${name}: ${e.message}`); }
}

let browser;
try {
  browser = await chromium.launch(chromiumLaunchOptions());
  const exercise = async (params, viewport, action) => {
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
    const outside = [], errors = [];
    try {
      await context.route('**/*', (route) => {
        if (new URL(route.request().url()).origin === url) return route.continue();
        outside.push(route.request().url());
        return route.abort();
      });
      const page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      page.setDefaultTimeout(3000);
      await page.goto(`${url}/index.html?${params}`);
      assert.equal(await page.locator('main h1').count(), 1);
      await action(page);
      assert.deepEqual(outside, []);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  };
  const phone = { width: 390, height: 844 }, desktop = { width: 1440, height: 900 };

  await check('390×844 shows the included action and baseline before the fold; the scenario does not create a hosted run', () => exercise('entry=book', phone, async (page) => {
    const primary = page.locator('[data-action="run-included"]');
    const rect = await primary.boundingBox();
    assert.ok(rect.height >= 44 && rect.y + rect.height <= 844);
    await visible(page, '1.2500');
    await visible(page, '0.8000');
    await visible(page, 'Oracle price missing');
    assert.ok(await bounds(page));
    await snap(page, '865-phone');
    await primary.focus();
    await page.keyboard.press('Enter');
    await visible(page, '1.0625');
    await visible(page, '0.6800');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'as-review-title');
    assert.equal((await data(page)).stats.starts, 0);
    assert.equal(await page.locator('main input').count(), 0);
  }));

  await check('320px reflow with a simulated keyboard leaves all controls reachable with visible focus', () => exercise('entry=book', { width: 320, height: 308 }, async (page) => {
    await quote(page);
    assert.ok(await bounds(page));
    await snap(page, '865-keyboard-reflow');
    const controls = await page.locator('main a[href], main button:not(:disabled), main select:not(:disabled), main input:not(:disabled)').count();
    await page.locator('#as-h').focus();
    for (let i = 0; i < controls - 1; i++) {
      await page.keyboard.press('Tab');
      assert.ok(await page.evaluate(() => {
        const el = document.activeElement;
        const r = el.getBoundingClientRect();
        return el.closest('main') && r.top >= -1 && r.bottom <= innerHeight + 1 && getComputedStyle(el).outlineStyle !== 'none'
          && (el.matches('input[type=checkbox]') ? el.closest('label').getBoundingClientRect().height >= 44 : r.height >= 44);
      }));
    }
    assert.equal((await data(page)).stats.starts, 0);
  }));

  await check('all five entry contexts enter Analyze and return to the originating surface', async () => {
    for (const [id, name] of Object.entries({ book: 'Book North', position: 'Position P-02', event: 'Governance event E-04', flow: 'Flow group F-07', report: 'Report draft R-16' })) {
      await exercise(`entry=${id}&entryView=true`, phone, async (page) => {
        assert.equal(await page.locator('main h1').textContent(), name);
        await press(page, 'analyze');
        await visible(page, name);
        await press(page, 'leave');
        assert.equal(await page.locator('main h1').textContent(), name);
        assert.equal(await page.evaluate(() => document.activeElement.id), 'as-entry-title');
      });
    }
  });

  await check('hosted terms are shown before explicit confirmation and a double click starts one run', () => exercise('entry=book', desktop, async (page) => {
    await quote(page);
    await visible(page, 'Hard maximum');
    await visible(page, '0.00576 USD');
    await visible(page, 'Book North allowance');
    await visible(page, 'positions, loan health, exposure');
    assert.equal((await data(page)).stats.starts, 0);
    await page.locator('[data-action="start-hosted"]').evaluate((button) => { button.click(); button.click(); });
    await visible(page, 'Check run status');
    await finish(page);
    await visible(page, 'Disagreement');
    await visible(page, 'loan-P02-rev7');
    await visible(page, '0.95');
    await visible(page, 'Not assessed: P-03');
    await visible(page, '0.00132 USD');
    assert.ok(await bounds(page));
    await page.evaluate(() => scrollTo(0, 0));
    await snap(page, '865-desktop');
    await page.getByRole('heading', { name: 'Disagreement', exact: true }).scrollIntoViewIfNeeded();
    await snap(page, '865-desktop-review');
    await page.getByRole('button', { name: 'Pin health factor with evidence' }).click();
    await visible(page, 'Pinned to draft');
    assert.deepEqual((await data(page)).draft.pinned[0].evidence, ['loan-P02-rev7']);
    assert.equal((await data(page)).stats.starts, 1);
    await page.goto(`${url}/index.html?entry=report`);
    await visible(page, 'Pinned to draft');
    await visible(page, 'loan-P02-rev7');
    await page.goto(`${url}/index.html?entry=book&role=viewer`);
    await visible(page, 'Cost receipt');
    assert.equal(await page.locator('[data-action="start-hosted"],[data-action="cancel"],[data-action="pin"]').count(), 0);
    await mode(page, 'hosted');
    await visible(page, 'Read-only access');
    await mode(page, 'connected');
    await visible(page, 'Read-only scope');
    assert.equal((await data(page)).stats.starts, 1);
  }));

  await check('leave, reload and resume an interrupted run by reference without starting again', () => exercise('entry=flow&case=interrupted', phone, async (page) => {
    await start(page);
    await press(page, 'check-status');
    await visible(page, 'The run was interrupted.');
    await snap(page, '865-phone-interrupted');
    await press(page, 'leave');
    await page.goto(`${url}/index.html?entry=flow&case=interrupted&entryView=true`);
    await press(page, 'resume');
    await visible(page, 'The run was interrupted.');
    const stats = await data(page);
    assert.equal(stats.stats.starts, 1);
    assert.equal(stats.stats.status, 1);
    await press(page, 'interrupted');
    await visible(page, 'Cost receipt');
    await visible(page, 'Disagreement');
    await visible(page, '0.95');
    await page.getByRole('heading', { name: 'Disagreement', exact: true }).scrollIntoViewIfNeeded();
    // No task name or status is split mid-word, and the table stays inside its card.
    assert.deepEqual(await page.locator('.as-table').evaluate((table) => [...table.querySelectorAll('tbody th, tbody td')].flatMap((cell) => {
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT), split = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) for (const m of node.data.matchAll(/\w+/g)) {
        const range = document.createRange(); range.setStart(node, m.index); range.setEnd(node, m.index + m[0].length);
        if (range.getClientRects().length > 1) split.push(m[0]);
      }
      return split;
    })), []);
    assert.ok(await bounds(page));
    await snap(page, '865-phone-review');
    assert.equal((await data(page)).stats.starts, 1);
  }));

  await check('cancel closes the existing simulated hold without a customer charge or a retry', () => exercise('entry=report', phone, async (page) => {
    await start(page);
    await press(page, 'cancel');
    await visible(page, 'The unused hold was released.');
    const snapshot = await data(page);
    assert.equal(snapshot.stats.starts, 1);
    assert.equal(snapshot.stats.cancels, 1);
    const [run] = Object.values(snapshot.runs);
    assert.equal(run.receipt.billable_total.nano, '0');
    assert.equal(run.receipt.unused_hold.nano, run.quote.maximum.nano);
  }));

  await check('an expired quote needs a new explicit confirmation; refreshing it creates no spend', () => exercise('case=expired_quote', phone, async (page) => {
    await start(page);
    await visible(page, 'This quote expired.');
    assert.equal((await data(page)).stats.starts, 0);
    await press(page, 'expired_quote');
    await visible(page, 'Hard maximum');
    assert.equal((await data(page)).stats.starts, 0);
    await press(page, 'start-hosted');
    await visible(page, 'Check run status');
    assert.equal((await data(page)).stats.starts, 1);
  }));

  await check('source denial offers an edited quote without a source task or any automatic spend', () => exercise('case=denied_source', phone, async (page) => {
    await quote(page);
    await visible(page, 'The source specialist cannot use this evidence.');
    await press(page, 'denied_source');
    await visible(page, 'Hard maximum');
    assert.ok(!(await page.locator('#as-quote li').allTextContents()).some((task) => task.startsWith('Sources')));
    assert.equal((await data(page)).stats.starts, 0);
  }));

  await check('a stale revision cannot authorize the old quote and scope refresh does not submit a run', () => exercise('case=stale_revision', phone, async (page) => {
    await start(page);
    await visible(page, 'The portfolio revision changed.');
    assert.equal((await data(page)).stats.starts, 0);
    await press(page, 'stale_revision');
    await visible(page, 'View 08');
    assert.equal((await data(page)).stats.starts, 0);
    assert.equal(await page.locator('[data-action="start-hosted"]').count(), 0);
  }));

  await check('a rejected narrative yields only deterministic results, zero charge and no pin action', () => exercise('case=rejected', phone, async (page) => {
    await start(page);
    await finish(page);
    await visible(page, 'Withheld statements');
    assert.equal(await page.getByRole('heading', { name: 'Verified synthesis' }).count(), 0);
    assert.equal(await page.locator('[data-action="pin"]').count(), 0);
    const [run] = Object.values((await data(page)).runs);
    assert.equal(run.result.status, 'fallback');
    assert.equal(run.receipt.billable_total.nano, '0');
  }));

  await check('unavailable hosted service and exhausted entitlement both preserve included calculations', async () => {
    await exercise('case=unavailable', phone, async (page) => {
      await quote(page);
      await visible(page, 'Hosted analysis is unavailable.');
      await press(page, 'unavailable');
      await press(page, 'run-included');
      await visible(page, '1.0625');
      assert.equal((await data(page)).stats.starts, 0);
    });
    await exercise('case=no_allowance', phone, async (page) => {
      await mode(page, 'hosted');
      await visible(page, 'Hosted allowance unavailable');
      assert.equal(await page.locator('[data-action="get-quote"],[data-action="start-hosted"]').count(), 0);
    });
  });

  await check('200% text at 320px reflows with reduced motion and independently available controls', () => exercise('entry=position', { width: 320, height: 568 }, async (page) => {
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    assert.ok(await bounds(page));
    assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), true);
    await press(page, 'run-included');
    await visible(page, '0.6800');
    assert.ok(await bounds(page));
    await snap(page, '865-phone-zoom');
  }));

  for (const theme of ['dark', 'light']) await check(`${theme} theme: body labels, the primary action and the focus indicator meet their contrast thresholds`, () => exercise('entry=book', phone, async (page) => {
    await page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
    await page.locator('[data-action="run-included"]').focus();
    const ratios = await page.evaluate(() => {
      const luminance = (color) => {
        const rgb = color.match(/[\d.]+/g).slice(0, 3).map((v) => {
          const n = Number(v) / 255;
          return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4;
        });
        return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
      };
      const contrast = (a, b) => {
        const values = [luminance(a), luminance(b)];
        return (Math.max(...values) + .05) / (Math.min(...values) + .05);
      };
      const style = (selector) => getComputedStyle(document.querySelector(selector));
      const primary = style('[data-action="run-included"]');
      return {
        label: contrast(style('.as-scope dt').color, style('.as-scope div').backgroundColor),
        button: contrast(primary.color, primary.backgroundColor),
        focus: contrast(primary.outlineColor, style('.as-setup').backgroundColor),
      };
    });
    assert.ok(ratios.label >= 4.5 && ratios.button >= 4.5 && ratios.focus >= 3, JSON.stringify(ratios));
  }));

  for (const width of [360, 375, 430, 768]) {
    await check(`${width}px has no scope or price overflow`, () => exercise('entry=report', { width, height: 844 }, async (page) => {
      await quote(page);
      assert.ok(await bounds(page));
    }));
  }

  await check('hidden model reasoning is never rendered, wherever the host puts it', () => {
    const secret = 'private-chain-of-thought';
    const claim = { task: 'portfolio', claim_id: 'p1', kind: 'health_factor', value: '0.8', sources: [], proof: { evidence_refs: ['ledger-one'] }, reasoning: secret };
    const result = { status: 'complete', scope_revision: 'r2', deterministic: 'Fixture result', narrative: 'Checked text', narrative_digest: 'sha256:x', reasoning: secret,
      tasks: [{ task: 'portfolio', state: 'accepted', fields: ['positions'], reasoning: secret }],
      verification: { supported: [claim], disagreements: [], critical: [{ claim_id: 'p2', critical: 'invented_price', reasoning: secret }], inserted: [] } };
    const html = renderStudio({ role: 'member', scope: { book: 'Book North', revision: 'View 07', revision_id: 'r2', cutoff: 1797336000000, disclosed: [] }, result });
    assert.ok(html.includes('Checked text') && html.includes('p2') && html.includes('health factor'));
    assert.ok(!html.includes(secret) && !/reasoning/i.test(html));
  });

  await check('pinning checks the task identity, current revision and retained evidence', () => {
    const draft = { revision_id: 'r2' };
    const results = [{ task: 'portfolio', claim_id: 'x1', class: 'supported', value: '0.8', sources: [], proof: { evidence_refs: ['ledger-one'] } },
      { task: 'source', claim_id: 'x1', class: 'contested', value: '0.9', sources: ['news-one'] }];
    assert.equal(pinToDraft(draft, { revision_id: 'r2', results }, 'x1').code, 'ambiguous_claim');
    assert.equal(pinToDraft(draft, { revision_id: 'r1', results }, { task: 'portfolio', claim_id: 'x1' }).code, 'stale_revision');
    assert.equal(pinToDraft(draft, { revision_id: 'r2', results }, { task: 'source', claim_id: 'x1' }).code, 'not_supported');
    assert.ok(pinToDraft(draft, { revision_id: 'r2', results }, { task: 'portfolio', claim_id: 'x1' }).ok);
    assert.deepEqual(draft.pinned[0].evidence, ['ledger-one']);
    assert.equal(insertNarrative(draft, { status: 'fallback', narrative: 'Rejected' }).code, 'narrative_not_accepted');
  });
} finally {
  await browser?.close();
  await new Promise((done) => server.close(done));
  await rm(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
