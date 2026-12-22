/* Standalone fixture-only browser check. Run from this folder with Playwright and Chromium installed:
 * node test-journeys.cjs (CHROMIUM_PATH may override the Playwright-managed Chromium).
 * No external network, wallet, payment or identity services.
 */
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(), headless: true, args: ['--no-sandbox'] });
  let passed=0, requests=0;
  const check=(condition,message)=>{assert.ok(condition,message);passed++};
  try{
    const widths=[320,360,375,390,430,768,1440];
    const errors=[];
    for(const width of widths){
      const page=await browser.newPage({viewport:{width,height:width<768?844:900},reducedMotion:'reduce'});
      page.on('pageerror', e=>errors.push(e.message));
      await page.route(/^https?:\/\//, r=>{requests++;return r.abort()});
      await page.goto(pathToFileURL(path.join(__dirname,'journeys.html')).href);
      const visible=async sel=>(await page.locator(sel).isVisible());
      // A nav click changes location.hash; the view switches on the asynchronous hashchange event.
      const go=async (hash,title)=>{await page.click(`nav a[href="${hash}"]`);await page.waitForFunction(id=>{const el=document.getElementById(id);return !!el&&el.checkVisibility()},title,{timeout:2000}).catch(()=>{});};
      const noOverflow=async()=>await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth);
      const txt=async sel=>await page.locator(sel).textContent();
      check(await visible('#subscription-title'),'subscription is visible '+width);
      for(const s of ['ready','loading','empty','partial','stale','denied','offline','error']){
        await page.selectOption('#sub-state',s);
        check(await noOverflow(),'subscription reflow '+width+' '+s);
        check((await page.locator('#sub-submit').isEnabled())===(s==='ready'),'submit guard '+s);
      }
      await page.selectOption('#sub-state','ready');
      for(let i=0;i<8;i++){
        await page.locator('#steps button').nth(i).click();
        await page.click('#sub-submit');const first=await txt('#receipt');
        await page.click('#sub-retry');
        check(first===await txt('#receipt') && first.includes('SIM-U'),'same receipt '+i);
        check((await txt('#announcement')).includes('Duplicate'),'duplicate notice');
      }
      await page.click('#suspend');check((await txt('#report-access')).includes('new client issuance'),'suspend separates issuance');
      await page.click('#restore');check((await txt('#access-status')).includes('Active'),'restore');
      await page.click('#cancel');check((await txt('#access-status')).includes('Ended'),'cancel');
      await go('#assistant','assistant-title');
      check(await visible('#assistant-title'),'AI visible');
      for(const entry of ['Risk Profiler (U007)','AI Risk Advisor (U008)']){
        await page.selectOption('#entry',{label:entry});await page.selectOption('#scope','missing');await page.click('#explain');
        check((await txt('#ai-message')).includes('Missing scope') && !(await visible('#evidence-detail')),'missing scope');
        await page.click('#return-ai');check(await page.evaluate(()=>document.activeElement.id==='scope'),'focus return');
      }
      await page.selectOption('#scope','supported');await page.check('#consent');
      for(const s of ['loading','empty','partial','stale','denied','offline','error','contradiction','personal']){
        await page.selectOption('#ai-state',s);await page.click('#explain');
        check(!(await visible('#evidence-detail')),'AI suppressed '+s);
        check(await noOverflow(),'AI reflow '+width+' '+s);
      }
      await page.click('#handoff');check((await txt('#review-log')).includes('no approved rating'),'human handoff not approval');
      await page.selectOption('#ai-state','ready');await page.click('#explain');
      check(await visible('#evidence-detail'),'evidence available');
      await page.click('#withdraw');check(!(await visible('#evidence-detail')) && !(await page.isChecked('#consent')),'withdrawal');
      await page.check('#consent');await page.selectOption('#host','external');await page.click('#explain');
      check((await txt('#ai-message')).includes('Nothing disclosed'),'host disabled');
      await page.selectOption('#host','internal');await page.selectOption('#scope','unsupported');await page.click('#explain');
      check((await txt('#ai-message')).includes('Unsupported scope'),'unsupported');
      await go('#trust','trust-title');check(await visible('#trust-title'),'trust visible');
      for(const s of ['stopped','unknown','healthy','403','404','offline','stale','quota','unsupported','unavailable','superseded']){
        await page.selectOption('#trust-state',s);
        check(await noOverflow(),'trust reflow '+width+' '+s);
        check((await txt('#current-score')).includes(s==='healthy'?'not a current rating':'Paused'),'score withheld '+s);
      }
      await page.click('#recover');check((await txt('#correction')).includes('cannot be recalled'),'superseded replacement');
      await page.selectOption('#trust-state','403');await page.click('#recover');
      check(await page.inputValue('#trust-state')==='unknown','safe return');
      await page.selectOption('#trust-state','stopped');
      check((await txt('#site-health')).includes('Operational') && (await txt('#feed-health')).includes('Interrupted'),'stopped feed distinct');
      await page.keyboard.press('Tab');
      check(await page.evaluate(()=>!!document.activeElement && document.activeElement!==document.body),'keyboard focus continues');
      await page.close();
    }
    check(errors.length===0,'no script errors '+errors.join(', '));
    check(requests===0,'no external requests '+requests);
    console.log(passed+' assertions passed at 320/360/375/390/430/768/1440 CSS px; no external HTTP requests. Physical devices, screen readers, 200% zoom, users and production unrun.');
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
