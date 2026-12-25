#!/usr/bin/env node
// Deploy gate for the isolated intel infrastructure (#1073, INT-005).
//
// Runs in the deploy job of .github/workflows/intel-infrastructure.yml before
// any Cloudflare call. Refuses (exit 1) unless the run is a workflow_dispatch
// on refs/heads/main, the operator typed the confirmation phrase for the exact
// config bytes being deployed, the config and migrations pass the infra
// check, no placeholder id remains, and the deploy credential and account are
// present, the deployment hold is cleared, the contract and the INT-003
// inventory record the same account mode, and the target account matches it:
// exactly the production site's account with no account_id in the config
// ("shared", owner decision 2026-12-22), or any account but production's
// ("separate"). The hold still refuses every deploy today.
// It reads only whether the credential is set, never its value, and
// prints the reasons, never a value.
//
// The gate checks the file at INTEL_DEPLOY_CONFIG, the same variable the
// deploy step passes to wrangler, and refuses unless it is the path the deploy
// contract names and INTEL_DEPLOY_PATHS pins. The confirmation phrase names
// GITHUB_SHA, so it approves one commit's code, migrations and config.
//
// The phrase is a guard against a mistaken dispatch, not the authorization.
// The authorization is the intel-production environment's required reviewers
// and its main-only deployment branch rule, which the owner sets on GitHub.
//
// Inputs (environment): GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_SHA,
// INTEL_DEPLOY_CONFIG, INTEL_DEPLOY_CONFIRM, CLOUDFLARE_API_TOKEN (presence
// only), CLOUDFLARE_ACCOUNT_ID (presence, and compared with the production account
// by account mode; never logged).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deployDecision, parseJsonc, deployAccountVerified } from "../tools/intel/lib/infra.mjs";
import { runCheck } from "./intel-infra-check.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;
let decision;
try {
  const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/infra/deploy.v1.json"), "utf8"));
  const configPath = env.INTEL_DEPLOY_CONFIG;
  const configText = typeof configPath === "string" && configPath === contract.config ? fs.readFileSync(path.join(root, configPath), "utf8") : null;
  const r = runCheck(root);
  const productionAccount = parseJsonc(fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8")).account_id;
  const configAccount = configText === null ? undefined : parseJsonc(configText).account_id;
  const inventoryAccountMode = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/bindings.v1.json"), "utf8")).account?.mode;
  decision = deployDecision({
    contract,
    event: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF,
    commit: env.GITHUB_SHA,
    confirm: env.INTEL_DEPLOY_CONFIRM,
    configPath,
    configText,
    configCheck: { ok: r.configErrors.length === 0, placeholders: r.placeholders },
    migrationsCheck: { ok: r.migrationErrors.length === 0 },
    provisionedCheck: r.provisioned,
    deployArgsOk: r.deployArgsOk,
    credentialPresent: typeof env.CLOUDFLARE_API_TOKEN === "string" && env.CLOUDFLARE_API_TOKEN.length > 0,
    accountPresent: typeof env.CLOUDFLARE_ACCOUNT_ID === "string" && env.CLOUDFLARE_ACCOUNT_ID.length > 0,
    accountIsolationVerified: deployAccountVerified({ mode: contract.account_mode, envAccount: env.CLOUDFLARE_ACCOUNT_ID, configAccount, productionAccount }),
    inventoryAccountMode,
  });
  if (!r.ok) for (const e of r.errors) console.log(`infra check: ${e.rule}: ${e.detail}`);
  if (r.placeholders.length) console.log(`not provisioned: ${r.placeholders.join(", ")}`);
  if (!r.provisioned.ok) for (const p of r.provisioned.problems) console.log(`provisioned allowlist: ${p.rule}: ${p.detail}`);
} catch (e) {
  console.log(`intel deploy gate: cannot evaluate (${e.message}); refusing`);
  decision = { allowed: false, reasons: ["config-invalid"] };
}
console.log(`intel deploy gate: ${decision.allowed ? "ALLOWED" : "DENIED"}${decision.reasons.length ? ` (${decision.reasons.join(", ")})` : ""}`);
process.exit(decision.allowed ? 0 : 1);
