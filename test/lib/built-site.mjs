// The generated site, for suites that check what visitors are served rather
// than (only) the templates it is rendered from (#79: facts, claims and
// rwa-provenance on the generated HTML).
//
//   const site = await builtSite();   // builds into a fresh temp directory
//   site.read("methodology/index.html"); site.html(); site.cleanup();
//
// BUILT_SITE_DIR=<dir> reads an existing build (dist/, or the Worker target's
// _site/) instead of building; cleanup() then leaves it alone. Otherwise the
// build runs once, at BUILT_SITE_TIME: a fixed instant far from any real
// date, so a value that leaks the build time into a stated fact (a review
// date, a model date) shows up as that year.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "../../scripts/build-site.mjs";

export const BUILT_SITE_TIME = "2031-05-05T06:07:08Z";

export async function builtSite({ dir = process.env.BUILT_SITE_DIR, target = "pages" } = {}) {
  let own = false;
  if (!dir) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "built-site-"));
    own = true;
    // build() reads SITE_* from the environment for anything not passed;
    // pin each so a caller's SITE_CONFIG overlay cannot leak in.
    await build({ out: dir, time: BUILT_SITE_TIME, target, config: "_config.yml", force: false });
  }
  dir = path.resolve(dir);
  if (!fs.existsSync(path.join(dir, "index.html"))) throw new Error(`built-site: ${dir} holds no index.html`);
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join("/")).sort();
  const read = (rel) => fs.readFileSync(path.join(dir, rel), "utf8");
  return {
    dir, files, read, own,
    exists: (rel) => fs.existsSync(path.join(dir, rel)),
    html: () => files.filter((f) => f.endsWith(".html")),
    // Visible text: scripts, styles and tags removed, entities for the
    // characters the templates use decoded, whitespace collapsed.
    text: (rel) => read(rel).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")
      // One pass so "&amp;" is not decoded into an entity a later replace would decode again.
      .replace(/&(?:nbsp|#160|amp|ndash|middot|#183);/g, (m) => ({
        "&nbsp;": " ", "&#160;": " ", "&amp;": "&", "&ndash;": "–", "&middot;": "·", "&#183;": "·",
      })[m])
      .replace(/\s+/g, " "),
    cleanup: () => { if (own) fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
