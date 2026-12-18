const { chromium } = require("/home/user/website/node_modules/playwright");
const H = require("/home/user/website/test/browser-harness.cjs");
(async () => {
  const server = await H.serve(); const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  for (const [w,h] of [[390,844],[640,450]]) {
  const { page } = await H.newPage(browser, base, { width: w, height: h });
  const fails = [];
  page.on("requestfailed", r => fails.push(r.url().slice(0,90)));
  page.on("response", r => { if (r.status()>=400) fails.push(r.status()+" "+r.url().slice(0,90)); });
  await page.goto(base + process.argv[2]); await page.waitForLoadState("networkidle");
  const r = await page.evaluate(() => { const vw = window.innerWidth; const out=[]; document.querySelectorAll("body *").forEach(e => { const b = e.getBoundingClientRect(); if (b.right > vw + 1 && b.width>0) { if(!(e.parentElement && e.parentElement.getBoundingClientRect().right > vw + 1)) out.push(e.tagName+"."+(e.className||"").toString().slice(0,40)+"#"+e.id+" right="+Math.round(b.right)+" text="+(e.textContent||"").trim().slice(0,50)); } }); return { vw, sw: document.documentElement.scrollWidth, out: out.slice(0,12) }; });
  console.log(w, JSON.stringify(r, null, 1)); console.log("failed/4xx:", [...new Set(fails)].join("\n  "));
  }
  await browser.close(); server.close();
})();
