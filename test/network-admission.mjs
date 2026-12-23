// Network admission under the strict Cloudflare source policy (#785, pilot #712).
//
//   node test/network-admission.mjs
//
// Offline. Reads docs/decisions/cloudflare-network-admission.json and checks
// the 25 decisions, the test namespaces, the node-family exclusions, the
// generated human view, and the decision function for an unknown chain, a
// signed-but-obsolete routing revision and a bridge deposit.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  ADMISSION_SCHEMA, PRODUCTION_DECISION_COUNT, REASONS, STRICT_EXCLUSIONS,
  decideSource, renderAdmissionView, validateAdmission,
} from "../worker/lib/network-admission.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const recordPath = path.join(root, "docs/decisions/cloudflare-network-admission.json");
const viewPath = path.join(root, "docs/decisions/cloudflare-network-admission.md");
const doc = JSON.parse(fs.readFileSync(recordPath, "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const codes = (d) => validateAdmission(d).map((p) => p.code);
const clone = () => structuredClone(doc);

const ISSUE_LIST = ["Ethereum", "Arbitrum One", "Base", "BNB Smart Chain", "Solana", "Polygon PoS", "OP Mainnet", "Avalanche C-Chain",
  "Sui", "Aptos", "Bitcoin", "Cosmos Hub", "TON", "TRON", "Hyperliquid", "Plasma", "Monad", "X Layer", "Gnosis", "Mantle",
  "Unichain", "Linea", "Scroll", "Stellar", "XRP Ledger"];

// ---- the record ----
check("the committed record is valid", validateAdmission(doc).length === 0, validateAdmission(doc));
check(`schema is ${ADMISSION_SCHEMA} with a revision`, doc.schema === ADMISSION_SCHEMA && /^\d{4}-\d{2}-\d{2}\.\d+$/.test(doc.revision), doc.revision);
check("exactly 25 distinct production decisions", doc.production.length === PRODUCTION_DECISION_COUNT && new Set(doc.production.map((r) => r.slug)).size === 25);
check("the 25 networks are exactly those #785 lists, in its order", JSON.stringify(doc.production.map((r) => r.network)) === JSON.stringify(ISSUE_LIST),
  doc.production.map((r) => r.network));
const eth = doc.production.find((r) => r.slug === "ethereum");
check("Ethereum is candidate-only and serves fixtures, not live reads", eth.decision === "candidate-only" && eth.effective_source === "fixture" && eth.reason === "candidate_not_admitted");
check("the other 24 are blocked with no source and no methods",
  doc.production.filter((r) => r.slug !== "ethereum").every((r) => r.decision === "blocked" && r.effective_source === "none" && r.method_set.length === 0 && r.reason === "no_cloudflare_native_source"));
check("every decision carries requested source, effective source and a reason from the closed set",
  doc.production.every((r) => r.requested_source && r.effective_source && REASONS.includes(r.reason)));
check("the owner signed all 25 decisions as recorded on 2026-12-23, and none is admitted", doc.production.every((r) => r.decision !== "admitted" && r.reviewer === "role:owner" && r.reviewed_on === "2026-12-23"));
check("a finality rule is approved for Ethereum only", doc.production.filter((r) => r.finality.approved_by).map((r) => r.slug).join() === "ethereum");
check("Sepolia and the fixture chain are in test namespaces, not production",
  doc.test_namespaces.map((t) => `${t.slug}:${t.namespace}`).join() === "sepolia:test,fixture-chain:fixture"
    && !doc.production.some((r) => /sepolia|fixture/.test(r.slug)));
check("the policy excludes node hosting, external RPC, tunnels and public fallbacks", STRICT_EXCLUSIONS.every((x) => doc.policy.excludes.includes(x)));
check("the default mode (#258) is recorded as unchanged", doc.policy.default_mode.owner_issue === 258 && doc.policy.default_mode.changed === false);
check("every production family has a node-family row marked unsupported on Cloudflare",
  doc.production.every((r) => doc.node_families.some((f) => f.family === r.family && f.cloudflare_hosting === "unsupported")));
check("node-family figures are recorded as not applicable (D04), dated and with no figure",
  doc.node_families.every((f) => ["ram", "persistent_disk", "peer_transport", "resync", "operator"].every((k) => f[k].value === null && f[k].status === "not_applicable" && f[k].decided_on === "2026-12-23")));
check("vendor links are https and undated (checked_on null)", doc.node_families.every((f) => f.vendor_links.every((l) => l.url.startsWith("https://") && l.checked_on === null)));
check("the record holds no credential, account id or endpoint URL with a key", !/(api[_-]?key|token=|secret|account_id|\/v[0-9]+\/[0-9a-f]{24,})/i.test(JSON.stringify(doc)));

// ---- validation negatives ----
for (const [name, patch] of [["with a figure", { value: "16 GB" }], ["without a date", { decided_on: null }]]) {
  const d = clone(); Object.assign(d.node_families[0].ram, patch);
  check(`"not applicable" ${name} → not_applicable_unfounded`, codes(d).includes("not_applicable_unfounded"), codes(d));
}
{
  const d = clone(); d.production.pop();
  check("24 decisions → production_count", codes(d).includes("production_count"));
  const d2 = clone(); d2.production[5] = { ...d2.production[5], slug: d2.production[4].slug };
  check("a repeated network → duplicate_slug", codes(d2).includes("duplicate_slug"));
  const d3 = clone(); Object.assign(d3.production[2], { decision: "admitted", effective_source: "cloudflare_native", reason: "admitted" });
  check("Base admitted without an approved native source → non_ethereum_not_blocked", codes(d3).includes("non_ethereum_not_blocked"));
  const d4 = clone(); d4.production[0].decision = "admitted";
  check("Ethereum admitted in this revision → ethereum_not_candidate_only", codes(d4).includes("ethereum_not_candidate_only"));
  const d5 = clone(); d5.production[3].source_mode = "external_rpc";
  check("a decision whose source is external RPC → excluded_source_mode", codes(d5).includes("excluded_source_mode"));
  const d6 = clone(); d6.production.push({ ...d6.production[0], slug: "sepolia", network: "Sepolia" }); d6.production.splice(1, 1);
  check("Sepolia in the production list → test_namespace_in_production", codes(d6).includes("test_namespace_in_production"));
  const d7 = clone(); d7.policy.default_mode.changed = true;
  check("a record that changes the default mode → default_mode_changed", codes(d7).includes("default_mode_changed"));
  const d8 = clone(); delete d8.production[7].reason;
  check("a decision without a reason → field_missing and decision_trace_incomplete", codes(d8).includes("field_missing") && codes(d8).includes("decision_trace_incomplete"));
  const d9 = clone(); d9.node_families[0].cloudflare_hosting = "supported";
  check("a node family marked hostable on Cloudflare → node_hosting_not_excluded", codes(d9).includes("node_hosting_not_excluded"));
  const d10 = clone(); d10.production[0].effective_source = "cloudflare_ethereum_gateway";
  check("a candidate that serves live reads → candidate_serves_live", codes(d10).includes("candidate_serves_live"));
  const d11 = clone(); Object.assign(d11.production[2], {
    decision: "admitted", effective_source: "cloudflare_native", reason: "admitted", reviewer: "reviewer-a",
    native_source_approval: { cloudflare_native: true, approved_by: "owner", c2_gates: "pass", c3_qualification: "pass" },
  });
  check("a separately approved Cloudflare-native source that passed C2 and C3 may leave blocked (shape only)", !codes(d11).includes("non_ethereum_not_blocked"), codes(d11));
  const d12 = clone(); d12.production[2].native_source_approval = { cloudflare_native: true, approved_by: "owner", c2_gates: "unresolved", c3_qualification: "pass" };
  Object.assign(d12.production[2], { decision: "admitted", effective_source: "cloudflare_native", reason: "admitted", reviewer: "r" });
  check("an approval whose C2 gates are unresolved does not unblock", codes(d12).includes("non_ethereum_not_blocked"));
}

// ---- decisions ----
const strict = (input) => decideSource(doc, { mode: "strict", ...input });
{
  const r = strict({ network: "eip155:999999" });
  check("unknown chain → unknown_network, no live ingestion, no coverage", r.reason === "unknown_network" && !r.live_ingestion && !r.establishes_coverage && r.effective_source === "none", r);
  const r2 = strict({ network: "not-a-chain" });
  check("unknown name → unknown_network", r2.reason === "unknown_network" && !r2.live_ingestion, r2);

  const obsolete = strict({ network: "ethereum", revision: { id: "rev-7", signed: true }, activeRevisionId: "rev-9" });
  check("a signed but obsolete routing revision → routing_revision_obsolete, no live ingestion",
    obsolete.reason === "routing_revision_obsolete" && !obsolete.live_ingestion && obsolete.effective_source === "none", obsolete);
  const noActive = strict({ network: "ethereum", revision: { id: "rev-7", signed: true } });
  check("a signed revision with no known active pointer → obsolete (fail closed)", noActive.reason === "routing_revision_obsolete" && !noActive.live_ingestion, noActive);
  const unsigned = strict({ network: "ethereum", revision: { id: "rev-9", signed: false }, activeRevisionId: "rev-9" });
  check("an unsigned current revision → routing_revision_unsigned", unsigned.reason === "routing_revision_unsigned" && !unsigned.live_ingestion, unsigned);

  const bridge = strict({ network: "base", event: { kind: "bridge_deposit", from: "ethereum" } });
  check("a bridge deposit to Base → bridge_event_not_destination_coverage, no live ingestion, no remote coverage",
    bridge.reason === "bridge_event_not_destination_coverage" && !bridge.live_ingestion && !bridge.establishes_coverage, bridge);
  const bridgeEth = strict({ network: "ethereum", event: { kind: "bridge_deposit" } });
  check("a bridge deposit even on the candidate network establishes no coverage", !bridgeEth.establishes_coverage && !bridgeEth.live_ingestion, bridgeEth);

  const ethR = strict({ network: 1 });
  check("chain id 1 → Ethereum, candidate_not_admitted, fixture only", ethR.network === "ethereum" && ethR.reason === "candidate_not_admitted" && ethR.effective_source === "fixture" && !ethR.live_ingestion, ethR);
  const ethCurrent = strict({ network: "ethereum", revision: { id: "rev-9", signed: true }, activeRevisionId: "rev-9" });
  check("a signed current revision still cannot make a candidate live", ethCurrent.reason === "candidate_not_admitted" && !ethCurrent.live_ingestion, ethCurrent);
  const aptos = strict({ network: "aptos" });
  check("Aptos is matched by name; its chain id 1 never resolves by number", aptos.network === "aptos" && strict({ network: "eip155:1" }).network === "ethereum");
  const sep = strict({ network: 11155111 });
  check("Sepolia → test_namespace_not_production", sep.network === "sepolia" && sep.reason === "test_namespace_not_production" && !sep.live_ingestion, sep);
  const fx = strict({ network: "fixture-chain" });
  check("the fixture chain → test_namespace_not_production", fx.reason === "test_namespace_not_production" && !fx.live_ingestion, fx);

  const all = doc.production.map((r) => strict({ network: r.slug }));
  check("under the strict policy no production network selects live ingestion in this revision", all.every((r) => !r.live_ingestion && !r.establishes_coverage), all.filter((r) => r.live_ingestion));
  check("every strict decision emits requested source, effective source and reason",
    [...all, obsolete, bridge, sep].every((r) => r.requested_source && r.effective_source && REASONS.includes(r.reason) && r.record_revision === doc.revision));

  const def = decideSource(doc, { network: "base" });
  check("default mode defers to the routing revision (#258), for every network, unchanged",
    def.mode === "default" && def.effective_source === "routing_revision" && def.reason === "default_mode_defers_to_routing_revision"
      && decideSource(doc, { network: "not-a-chain" }).reason === "default_mode_defers_to_routing_revision", def);
  let threw = false; try { decideSource(doc, { mode: "loose", network: "base" }); } catch { threw = true; }
  check("an unknown mode throws rather than defaulting", threw);
}

// ---- the routing-policy module (#258) does not import the strict policy ----
{
  const src = fs.readFileSync(path.join(root, "worker/lib/chain/routing-policy.js"), "utf8");
  check("routing-policy.js does not import network-admission (default mode untouched)", !/network-admission/.test(src));
}

// ---- generated view ----
{
  const view = renderAdmissionView(doc);
  check("the committed human view equals the generated view", fs.readFileSync(viewPath, "utf8") === view);
  check("the view is deterministic", renderAdmissionView(clone()) === view);
  check("the view lists all 25 networks and both test namespaces",
    ISSUE_LIST.every((n) => view.includes(`| ${n} |`)) && view.includes("| test | Sepolia |") && view.includes("| fixture | Fixture chain |"));
  const run = spawnSync(process.execPath, [path.join(root, "scripts/network-admission-view.mjs"), "--check"], { encoding: "utf8" });
  check("scripts/network-admission-view.mjs --check passes on the committed files", run.status === 0, run.stderr);
}

// ---- an admitted network still needs a signed, current revision ----
{
  const d = clone(); d.production[0].decision = "admitted";
  const ask = (extra) => decideSource(d, { mode: "strict", network: "ethereum", ...extra });
  const none = ask({});
  check("admitted with no routing revision → routing_revision_missing, not live", none.reason === "routing_revision_missing" && none.effective_source === "none" && !none.live_ingestion && !none.establishes_coverage, none);
  check("a revision object is not enough: unsigned and obsolete still refuse",
    ask({ revision: { id: "r1" }, activeRevisionId: "r1" }).reason === "routing_revision_unsigned" && ask({ revision: { id: "r0", signed: true }, activeRevisionId: "r1" }).reason === "routing_revision_obsolete");
  check("only a signed, current revision selects the source", ask({ revision: { id: "r1", signed: true }, activeRevisionId: "r1" }).live_ingestion === true);
}

// ---- anything but the word "admitted" refuses, even with a signed, current revision ----
{
  const at = (i, over) => { const d = clone(); Object.assign(d.production[i], over); return decideSource(d, { mode: "strict", network: d.production[i].slug, revision: { id: "r1", signed: true }, activeRevisionId: "r1" }); };
  const eth = clone().production.findIndex((r) => r.slug === "ethereum"), base = clone().production.findIndex((r) => r.slug === "base");
  const odd = ["refused", "pending", "Admitted", "", null, undefined].map((decision) => at(eth, { decision }));
  check("a refused, pending, misspelt or absent decision never selects a source", odd.every((r) => r.reason === "decision_not_admitted" && r.effective_source === "none" && !r.live_ingestion && !r.establishes_coverage), odd);
  const bare = at(base, { decision: "admitted", source_mode: "cloudflare_native_x" });
  check("a non-Ethereum network marked admitted without an approved native source is refused", bare.reason === "native_source_not_approved" && !bare.live_ingestion, bare);
  const half = at(base, { decision: "admitted", source_mode: "cloudflare_native_x", native_source_approval: { cloudflare_native: true, approved_by: "role:owner", c2_gates: "unresolved", c3_qualification: "pass" } });
  check("an approval with open gates is not an approval", half.reason === "native_source_not_approved", half);
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
