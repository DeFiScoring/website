// node A1.focus.cjs <root> [screenshot dir]: focus after keyboard actions, plus export file contents.
"use strict";
const path = require("node:path"), { pathToFileURL } = require("node:url");
const ROOT = path.resolve(process.argv[2] || "."), SHOTS = process.argv[3];
const H = require(path.join(ROOT, "test/browser-harness.cjs"));
const { chromium } = require("playwright");
let bad = 0;
const say = (ok, n, d) => { if (!ok) bad++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}  ${d}`); };
(async () => {
  const b = await chromium.launch(H.chromiumLaunchOptions()), ctx = await b.newContext();
  await ctx.route(/^https?:/, r => r.abort());
  const open = async (pg, q, w, h) => { const p = await ctx.newPage(); p.setDefaultTimeout(4000); await p.setViewportSize({ width: w, height: h }); await p.goto(pathToFileURL(path.join(ROOT, "prototype/713/pass3", pg + ".html")).href + (q ? "?" + q : "")); return p; };
  const where = p => p.evaluate(() => { const e = document.activeElement; return { tag: e.tagName, id: e.id, text: (e.innerText || "").replace(/\s+/g, " ").slice(0, 110) }; });
  const F = [["Q12Report390", "scenario=render-failed", "Retry print layout", "bn"], ["Q12Report390", "scenario=stale", "Check for a new read", "bn"], ["Q12Report390", "scenario=feed-failed", "Check for a new read", "bn"], ["Q12Report390", "", "Issue as exceptions-only", "iss"],
    ["Q12Oracle430", "step=recovered", "Update report to the new read", "bn"], ["Q12Oracle430", "", "Issue as exceptions-only", "isn"], ["Q12Pricing320", "scenario=unavailable", "Try again", "pst"], ["Q12Pricing320", "scenario=stale", "Refresh catalogue", "pst"]];
  for (const [pg, q, name, id] of F) {
    const p = await open(pg, q, pg === "Q12Pricing320" ? 320 : pg === "Q12Oracle430" ? 430 : 390, 844), n = `${pg}?${q} · ${name}`;
    try {
      const l = await where(p); if (l.tag !== "BODY") say(false, n, "focus moved on load " + JSON.stringify(l));
      await p.getByRole("button", { name, exact: true }).focus(); await p.keyboard.press("Enter"); await p.waitForTimeout(100);
      const a = await where(p); say(a.id === id, n, JSON.stringify(a));
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `${pg}-${q.replace(/\W/g, "-")}-after.png`) });
    } catch (e) { say(false, n, e.message.split("\n")[0]); }
    await p.close();
  }
  // Export files: same keys in both, same values, count, evidence.
  const E = { after: ["observed", 1.25, "EX-104", "1 of 3 positions", "EX-103"], "render-failed": ["observed", 1.25, "EX-104", "1 of 3 positions", "EX-103"], "feed-failed": ["unavailable", null, "EX-104", "0 of 3 positions", "EX-103"], stale: ["stale", null, "EX-104", "0 of 3 positions", "EX-103"], recovered: ["observed", 1.25, "[NEW EVIDENCE ID]", "1 of 3 positions", "EX-104"] };
  for (const [sc, x] of Object.entries(E)) {
    const p = await open("Q12Report390", "scenario=" + sc, 390, 844);
    await p.getByRole("button", { name: "Export", exact: true }).click();
    const body = async n => { const h = await p.getByRole("link", { name: n, exact: true }).getAttribute("href"); return decodeURIComponent(h.slice(h.indexOf(",") + 1)); };
    const [, hd, ...rows] = (await body("CSV")).split("\n").map(l => l.split(",")), j = JSON.parse(await body("JSON")), errs = [];
    j.positions.forEach((o, i) => { if (Object.keys(o).join() !== hd.join()) errs.push("keys differ: " + hd.filter(k => !(k in o))); hd.forEach((k, c) => { const v = o[k] == null ? "" : Array.isArray(o[k]) ? o[k].join(";") : String(o[k]); if (k in o && v !== rows[i][c]) errs.push(`${o.subject}.${k} ${v} / ${rows[i][c]}`); }); });
    const o = j.positions[0], got = [o.status, o.value, o.evidence_id, j.assessed, o.supersedes];
    if (JSON.stringify(got) !== JSON.stringify(x)) errs.push("got " + JSON.stringify(got));
    if (sc === "recovered" && /EX-104.*24000000|"observed_block":24000000/.test(JSON.stringify(o))) errs.push("old block");
    say(!errs.length, "export files " + sc, errs.join("; ") || rows[0].join(","));
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `export-${sc}.png`) });
    await p.close();
  }
  // The link between the two boards keeps the state.
  for (const [step, txt] of [["open", "LTV 64%"], ["oracle", "ORC-504 at 12:01:10 UTC"], ["stale", "no observation newer"], ["offline", "no observation newer"], ["recovered", "no observation newer"], ["recovered+", "A new read of P-01 arrived"]]) {
    const p = await open("Q12Oracle430", "step=" + step.replace("+", ""), 430, 932);
    if (step.endsWith("+")) await p.getByRole("button", { name: "Update report to the new read" }).click();
    await p.getByRole("link", { name: "Report actions" }).click(); await p.waitForLoadState();
    const t = await p.evaluate(() => document.getElementById("dc-root").innerText);
    say(t.includes(txt), "Report actions from " + step, p.url().split("/").pop()); await p.close();
  }
  if (SHOTS) for (const [pg, q, w, h] of [["Q12Report390", "scenario=feed-failed", 390, 844], ["Q12Report390", "scenario=feed-failed", 320, 700], ["Q12Oracle430", "step=oracle", 430, 932]]) { const p = await open(pg, q, w, h); await p.screenshot({ path: path.join(SHOTS, `${pg}-${w}.png`) }); await p.close(); }
  if (SHOTS) { const p = await open("Q12Handoff", "", 1440, 900); await p.getByRole("button", { name: "P-01 · 12:01:10 feed failed" }).click(); await p.screenshot({ path: path.join(SHOTS, "handoff.png") }); }
  await b.close(); process.exit(bad ? 1 : 0);
})();
