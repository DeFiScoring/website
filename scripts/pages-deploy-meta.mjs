#!/usr/bin/env node
// Validate the deployment record `wrangler pages deploy` writes to
// WRANGLER_OUTPUT_FILE_PATH (type "pages-deploy-detailed") before anything is
// smoke-tested against it. Runs in the secretless verify jobs of
// .github/workflows/pages.yml; the record arrives in the DEPLOY_RECORD env var.
//
//   DEPLOY_RECORD='{...}' node scripts/pages-deploy-meta.mjs --project <name> \
//     --environment preview|production --branch <branch> --revision <40-hex>
//
// A preview branch is `pr-<n>` (a PR preview) or `rc-<first 12 hex of the
// revision>` (the release candidate of a push to main, #81).
//
// Prints `url=<immutable deployment URL>` and, when Wrangler reported one,
// `alias=<branch alias URL>`, ready for $GITHUB_OUTPUT. Exit 1 when the record
// does not describe the deployment this run asked for, 2 on bad usage.

import fs from "node:fs";
import { pathToFileURL } from "node:url";

export function validateRecord(raw, { project, environment, branch, revision }) {
  const problems = [];
  let r;
  try { r = JSON.parse(raw); } catch { return { problems: ["the deployment record is not JSON (did the upload finish?)"] }; }
  if (!r || r.type !== "pages-deploy-detailed") problems.push(`record type is ${JSON.stringify(r?.type)}, expected "pages-deploy-detailed"`);
  if (r?.pages_project !== project) problems.push(`deployed to project ${JSON.stringify(r?.pages_project)}, expected ${project}`);
  if (r?.environment !== environment) problems.push(`Pages environment is ${JSON.stringify(r?.environment)}, expected ${environment}`);
  const commit = r?.deployment_trigger?.metadata?.commit_hash;
  if (commit !== revision) problems.push(`deployment commit is ${JSON.stringify(commit)}, expected the build revision ${revision}`);
  const host = (u) => { try { const x = new URL(u); return x.protocol === "https:" && !x.port && x.pathname === "/" && !x.search ? x.hostname : null; } catch { return null; } };
  const esc = project.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  const urlHost = host(String(r?.url ?? "").replace(/\/$/, "") + "/");
  if (!urlHost || !new RegExp(`^[0-9a-f]{8}\\.${esc}\\.pages\\.dev$`).test(urlHost))
    problems.push(`deployment URL ${JSON.stringify(r?.url)} is not an immutable https://<8 hex>.${project}.pages.dev URL`);
  if (environment === "preview") {
    // pr-<n>: a PR preview. rc-<12 hex>: the release candidate of a push to
    // main (#81), bound to the build revision it was uploaded for.
    if (/^rc-/.test(branch)) {
      if (!/^rc-[0-9a-f]{12}$/.test(branch) || branch !== `rc-${String(revision).slice(0, 12)}`)
        problems.push(`release-candidate branch ${JSON.stringify(branch)} is not rc-<first 12 hex of the build revision ${revision}>`);
    } else if (!/^pr-[0-9]+$/.test(branch)) problems.push(`preview branch ${JSON.stringify(branch)} is not pr-<number> or rc-<12 hex>`);
    if (r?.production_branch && branch === r.production_branch) problems.push(`preview branch equals the production branch ${r.production_branch}`);
  } else if (r?.production_branch !== branch) {
    problems.push(`production upload went to branch ${JSON.stringify(branch)} but the project's production branch is ${JSON.stringify(r?.production_branch)}`);
  }
  let alias = null;
  if (r?.alias) {
    const want = environment === "preview" ? `${branch}.${project}.pages.dev` : null;
    const aliasHost = host(String(r.alias).replace(/\/$/, "") + "/");
    if (environment === "preview" && aliasHost !== want) problems.push(`preview alias ${JSON.stringify(r.alias)} is not https://${want}`);
    else alias = `https://${aliasHost}`;
  }
  return { problems, url: urlHost ? `https://${urlHost}` : null, alias, deployment_id: r?.deployment_id ?? null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] ?? "" : ""; };
  const opts = { project: arg("--project"), environment: arg("--environment"), branch: arg("--branch"), revision: arg("--revision") };
  if (!/^[a-z0-9-]+$/.test(opts.project) || !["preview", "production"].includes(opts.environment) || !opts.branch || !/^[0-9a-f]{40}$/.test(opts.revision)) {
    console.error("usage: DEPLOY_RECORD=... pages-deploy-meta.mjs --project <name> --environment preview|production --branch <b> --revision <40-hex>");
    process.exit(2);
  }
  const v = validateRecord(process.env.DEPLOY_RECORD ?? "", opts);
  if (v.problems.length) {
    for (const p of v.problems) console.error(`::error title=post-upload: deployment record rejected::${p}`);
    process.exit(1);
  }
  console.log(`url=${v.url}`);
  if (v.alias) console.log(`alias=${v.alias}`);
  if (v.deployment_id) console.log(`deployment_id=${v.deployment_id}`);
}
