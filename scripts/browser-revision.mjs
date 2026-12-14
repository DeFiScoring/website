#!/usr/bin/env node
// The installed browser must be the build the lockfile's Playwright expects
// (#579). Prints both and exits 1 on a mismatch, 2 when it cannot tell.
//
//   node scripts/browser-revision.mjs [chromium|firefox|webkit ...]   (default: chromium)
//
// Expected: node_modules/playwright-core/browsers.json (installed from
// package-lock.json). Actual: the version reported by the browser Playwright
// launches with no executablePath, which is what `npx playwright install`
// put in place. CHROMIUM_PATH, when set, is launched instead and checked the
// same way, so a pinned path that is not the lockfile's build also fails.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function expectedBrowsers(dir = root) {
  const file = path.join(dir, "node_modules", "playwright-core", "browsers.json");
  const pw = JSON.parse(fs.readFileSync(path.join(dir, "node_modules", "playwright", "package.json"), "utf8")).version;
  const list = JSON.parse(fs.readFileSync(file, "utf8")).browsers;
  const pick = (n) => list.find((b) => b.name === n);
  return { playwright: pw, chromium: pick("chromium"), firefox: pick("firefox"), webkit: pick("webkit") };
}

// Chromium reports 159.0.8154.6 for browserVersion 159.0.8154.6; Firefox
// "159.0" and WebKit "27.2" likewise. Compare the leading components the
// lockfile states.
export function sameVersion(expected, actual) {
  if (!expected || !actual) return false;
  const e = String(expected).split("."), a = String(actual).split(".");
  return e.every((x, i) => a[i] === x);
}

async function main() {
  const engines = process.argv.slice(2).length ? process.argv.slice(2) : ["chromium"];
  let exp;
  try { exp = expectedBrowsers(); } catch (e) { console.error(`browser revision: cannot read the lockfile's browser list (${e.message})`); return 2; }
  const pw = require("playwright");
  let bad = 0;
  for (const name of engines) {
    const want = exp[name];
    if (!want) { console.error(`browser revision: unknown engine "${name}"`); return 2; }
    const opts = name === "chromium" && process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {};
    let got = null, why = "";
    try { const b = await pw[name].launch(opts); got = b.version(); await b.close(); } catch (e) { why = e.message.split("\n")[0]; }
    const line = `${name}: lockfile playwright ${exp.playwright} expects revision ${want.revision} (${want.browserVersion}); installed ${got || `none (${why})`}`;
    if (got && sameVersion(want.browserVersion, got)) console.log(`OK    ${line}`);
    else { bad++; console.log(`FAIL  ${line}`); }
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${got && sameVersion(want.browserVersion, got) ? "✅" : "❌"} ${line}\n`);
  }
  return bad ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
}
