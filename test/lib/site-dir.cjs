// Which built site the browser and workerd suites serve (#79).
//
//   SITE_DIR (or a suite's --site) wins.
//   Otherwise dist/: `npm run build` (scripts/build-site.mjs, the Node build).
//   If dist/ has not been built, _site/: the Worker's assets directory, which
//   wrangler's build.command fills. On CI the site job builds _site/ through
//   `wrangler deploy --dry-run`; once the Jekyll retirement patch is applied
//   (docs/handoffs/2026-12-15/S02R-jekyll-retirement.patch) that is the Node
//   build's worker target too, so both defaults are the same Node output.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const BUILD_HINT = "npm run build (scripts/build-site.mjs → dist/), or SITE_DIR=<dir> for another build";

function defaultSiteDir(root = ROOT) {
  const dist = path.join(root, "dist");
  if (fs.existsSync(path.join(dist, "index.html"))) return dist;
  const site = path.join(root, "_site");
  if (fs.existsSync(path.join(site, "index.html"))) return site;
  return dist;  // neither built: name the one `npm run build` writes
}

function siteDir({ env = process.env, explicit, root = ROOT } = {}) {
  return path.resolve(explicit || env.SITE_DIR || defaultSiteDir(root));
}

module.exports = { siteDir, defaultSiteDir, BUILD_HINT, ROOT };
