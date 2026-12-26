// Network admission under the strict Cloudflare source policy (#785, pilot #712).
//
// docs/decisions/cloudflare-network-admission.json is the versioned record:
// exactly 25 production decisions, Ethereum candidate-only and every other
// network blocked, plus two test namespaces (Sepolia, the fixture chain) kept
// apart from production. This module validates that record, renders its human
// view, and answers one question: under a given policy mode, which source may
// serve a network, and why.
//
// The strict policy is opt-in. In the default mode the answer defers to the
// routing revisions of #258 and nothing here changes that mode.
//
// Pure: no I/O, no clock unless passed.

export const ADMISSION_SCHEMA = "network-admission/1";
export const PRODUCTION_DECISION_COUNT = 25;
export const DECISIONS = Object.freeze(["candidate-only", "admitted", "blocked"]);
export const STRICT_EXCLUSIONS = Object.freeze(["self_hosted_node", "external_rpc", "tunnel_to_third_party_node", "public_fallback_endpoint"]);
export const MODES = Object.freeze(["default", "strict"]);
export const REASONS = Object.freeze([
  "default_mode_defers_to_routing_revision",
  "unknown_network",
  "test_namespace_not_production",
  "bridge_event_not_destination_coverage",
  "routing_revision_missing",
  "routing_revision_unsigned",
  "routing_revision_obsolete",
  "no_cloudflare_native_source",
  "excluded_source_mode",
  "candidate_not_admitted",
  "ambiguous_network_record",
  "decision_not_admitted",
  "native_source_not_approved",
  "admitted",
]);

const REQUIRED_FIELDS = Object.freeze([
  "slug", "network", "family", "chain_id", "genesis", "client", "source_mode", "method_set", "finality",
  "trust", "history", "gap_handling", "recovery", "rights", "cost_status", "reviewer", "reopen_condition",
  "decision", "requested_source", "effective_source", "reason",
]);
const NODE_FAMILY_FIELDS = Object.freeze(["ram", "persistent_disk", "peer_transport", "resync", "operator"]);

/** Every problem in an admission record; an empty list means it is valid. */
export function validateAdmission(doc) {
  const problems = [];
  const bad = (code, detail) => problems.push({ code, detail });
  if (!doc || doc.schema !== ADMISSION_SCHEMA) bad("schema", doc?.schema ?? null);
  if (!doc?.revision || typeof doc.revision !== "string") bad("revision_missing", null);
  const policy = doc?.policy ?? {};
  if (policy.mode !== "strict") bad("policy_mode", policy.mode ?? null);
  for (const x of STRICT_EXCLUSIONS) if (!(policy.excludes ?? []).includes(x)) bad("policy_exclusion_missing", x);
  if (policy.default_mode?.owner_issue !== 258 || policy.default_mode?.changed !== false) bad("default_mode_changed", policy.default_mode ?? null);

  const prod = Array.isArray(doc?.production) ? doc.production : [];
  if (prod.length !== PRODUCTION_DECISION_COUNT) bad("production_count", prod.length);
  const slugs = new Set();
  const names = new Set();
  const chains = new Set();
  const plain = (v) => String(v ?? "").trim().toLowerCase();
  for (const r of prod) {
    const id = r?.slug ?? "?";
    for (const f of REQUIRED_FIELDS) if (!(f in (r ?? {}))) bad("field_missing", `${id}.${f}`);
    // Compared as plain text: "ethereum " beside "ethereum" is one network twice.
    if (slugs.has(plain(r.slug))) bad("duplicate_slug", r.slug);
    if (names.has(plain(r.network))) bad("duplicate_network", r.network);
    slugs.add(plain(r.slug)); names.add(plain(r.network));
    if (r.slug !== plain(r.slug)) bad("slug_not_plain", r.slug);
    if (EVM_FAMILIES.includes(r.family) && Number.isInteger(r.chain_id?.value)) {
      if (chains.has(r.chain_id.value)) bad("duplicate_chain_id", `${id}:${r.chain_id.value}`);
      chains.add(r.chain_id.value);
    }
    if (!DECISIONS.includes(r.decision)) bad("decision_unknown", `${id}:${r.decision}`);
    if (STRICT_EXCLUSIONS.includes(r.source_mode)) bad("excluded_source_mode", `${id}:${r.source_mode}`);
    if (!r.requested_source || !r.effective_source || !REASONS.includes(r.reason)) bad("decision_trace_incomplete", id);
    if (r.slug === "ethereum") {
      if (r.decision !== "candidate-only") bad("ethereum_not_candidate_only", r.decision);
    } else if (r.decision !== "blocked" && !approvedNativeSource(r)) {
      bad("non_ethereum_not_blocked", `${id}:${r.decision}`);
    }
    if (r.decision === "blocked" && (r.effective_source !== "none" || (r.method_set ?? []).length)) bad("blocked_has_source", id);
    if (r.decision === "candidate-only" && r.effective_source !== "fixture") bad("candidate_serves_live", id);
    if (r.decision === "admitted" && !r.reviewer) bad("admitted_without_reviewer", id);
  }
  const test = Array.isArray(doc?.test_namespaces) ? doc.test_namespaces : [];
  for (const t of test) {
    if (slugs.has(t.slug)) bad("test_namespace_in_production", t.slug);
    if (!["test", "fixture"].includes(t.namespace)) bad("test_namespace_kind", `${t.slug}:${t.namespace}`);
  }
  for (const need of ["sepolia", "fixture-chain"]) if (!test.some((t) => t.slug === need)) bad("test_namespace_missing", need);
  const prodIds = new Set(prod.map((r) => r.chain_id?.value).filter((v) => v !== null && v !== undefined).map(String));
  for (const t of test) if (t.chain_id?.value != null && prodIds.has(String(t.chain_id.value))) bad("test_chain_id_collides", t.slug);

  const fams = new Map((doc?.node_families ?? []).map((f) => [f.family, f]));
  for (const r of prod) if (!fams.has(r.family)) bad("node_family_missing", `${r.slug}:${r.family}`);
  for (const f of fams.values()) {
    for (const k of NODE_FAMILY_FIELDS) {
      if (!f[k] || !("value" in f[k])) bad("node_family_field_missing", `${f.family}.${k}`);
      // "Not applicable" is a dated decision that holds only while the node cannot be hosted, never a figure.
      else if (f[k].status === "not_applicable" && (f[k].value !== null || !f[k].decided_on || f.cloudflare_hosting !== "unsupported")) bad("not_applicable_unfounded", `${f.family}.${k}`);
    }
    if (f.cloudflare_hosting !== "unsupported") bad("node_hosting_not_excluded", f.family);
    for (const l of f.vendor_links ?? []) if (!/^https:\/\//.test(l.url ?? "") || !("checked_on" in l)) bad("vendor_link_shape", f.family);
  }
  return problems;
}

// A non-Ethereum network may leave `blocked` only with a separately approved
// Cloudflare-native source that passed the same criteria. The record carries
// none today; the shape is fixed so a test can exercise it.
function approvedNativeSource(r) {
  const a = r.native_source_approval;
  return !!(a && a.cloudflare_native === true && a.approved_by && a.c2_gates === "pass" && a.c3_qualification === "pass");
}

/**
 * Which source may serve `network` under `mode`.
 *
 * input: { mode, network (slug, name or numeric chain id), event: {kind}?,
 *          revision: {id, signed}?, activeRevisionId? }
 * Returns { mode, network, requested_source, effective_source, reason,
 *           live_ingestion, establishes_coverage, record_revision }.
 */
export function decideSource(doc, { mode = "default", network, event = null, revision = null, activeRevisionId = null } = {}) {
  if (!MODES.includes(mode)) throw new TypeError(`unknown mode ${mode}`);
  const out = (requested, effective, reason, live = false, coverage = false, slug = null) => ({
    mode, network: slug ?? (network == null ? null : String(network)), requested_source: requested, effective_source: effective,
    reason, live_ingestion: live, establishes_coverage: coverage, record_revision: doc.revision,
  });
  if (mode === "default") return out("routing_revision", "routing_revision", "default_mode_defers_to_routing_revision");

  const testNs = (doc.test_namespaces ?? []).find((t) => matches(t, network));
  if (testNs) return out("cloudflare_native", "none", "test_namespace_not_production", false, false, testNs.slug);
  const found = (doc.production ?? []).filter((r) => matches(r, network));
  const rec = found[0];
  if (!rec) return out("cloudflare_native", "none", "unknown_network");
  // Two records for one network do not say which one stands.
  if (found.length > 1) return out("cloudflare_native", "none", "ambiguous_network_record", false, false, rec.slug);
  const own = (requested, effective, reason, live = false) => out(requested, effective, reason, live, live, rec.slug);

  if (event?.kind === "bridge_deposit" || event?.kind === "bridge_withdrawal") {
    return { ...own(rec.requested_source, "none", "bridge_event_not_destination_coverage"), establishes_coverage: false };
  }
  if (revision) {
    if (revision.signed !== true) return own(rec.requested_source, "none", "routing_revision_unsigned");
    if (activeRevisionId == null || revision.id !== activeRevisionId) return own(rec.requested_source, "none", "routing_revision_obsolete");
  }
  if (STRICT_EXCLUSIONS.includes(rec.source_mode)) return own(rec.requested_source, "none", "excluded_source_mode");
  if (rec.decision === "blocked") return own(rec.requested_source, "none", "no_cloudflare_native_source");
  if (rec.decision === "candidate-only") return own(rec.requested_source, "fixture", "candidate_not_admitted");
  // Only the word "admitted" admits: refused, pending, misspelt or absent does not.
  if (rec.decision !== "admitted") return own(rec.requested_source, "none", "decision_not_admitted");
  if (rec.slug !== "ethereum" && !approvedNativeSource(rec)) return own(rec.requested_source, "none", "native_source_not_approved");
  // Live reads need a signed, current revision; its absence is not consent.
  if (!revision) return own(rec.requested_source, "none", "routing_revision_missing");
  return own(rec.requested_source, rec.source_mode, "admitted", true);
}

// A bare number, or "eip155:<n>", names an EVM chain id. Chain ids of other
// families (Aptos also uses 1) are never matched by number.
export const EVM_FAMILIES = Object.freeze(["evm-l1", "evm-l2", "op-stack", "arbitrum-nitro", "bsc", "polygon-pos", "avalanche", "monad"]);
function matches(r, network) {
  if (network == null) return false;
  const n = String(network).toLowerCase();
  if (r.slug === n || String(r.network).toLowerCase() === n) return true;
  const m = /^(?:eip155:)?(\d+)$/.exec(n);
  const evm = EVM_FAMILIES.includes(r.family) || r.namespace === "test" || r.namespace === "fixture";
  return !!(m && evm && Number.isInteger(r.chain_id?.value) && String(r.chain_id.value) === m[1]);
}

const cell = (v) => {
  if (v == null) return "—";
  if (typeof v === "object" && v.status === "not_applicable") return "not applicable";
  if (typeof v === "object" && "value" in v) return v.value == null ? `unverified${v.note ? ` (${v.note})` : ""}` : `${v.value}${v.note ? ` (${v.note})` : ""}`;
  if (Array.isArray(v)) return v.length ? v.map((x) => `\`${x}\``).join(", ") : "none";
  return String(v);
};
// Backslashes first, so an input "\\|" cannot turn the escape into a literal pipe.
export const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");

/** The generated human view. Deterministic: same record, same bytes. */
export function renderAdmissionView(doc) {
  const L = [];
  L.push("<!-- Generated from cloudflare-network-admission.json by scripts/network-admission-view.mjs. Do not edit by hand. -->");
  L.push(`# Cloudflare network admission (#785)`, "");
  L.push(`Record revision \`${doc.revision}\` · schema \`${doc.schema}\` · pilot #${doc.pilot}`, "");
  L.push(`**Policy \`${doc.policy.id}\` (${doc.policy.mode}).** ${doc.policy.statement}`, "");
  L.push(`Excluded: ${doc.policy.excludes.map((x) => `\`${x}\``).join(", ")}.`, "");
  L.push(`${doc.policy.default_mode.note}`, "");
  L.push(`${doc.policy.bridge_events}`, "");
  const counts = {};
  for (const r of doc.production) counts[r.decision] = (counts[r.decision] ?? 0) + 1;
  L.push(`## Production decisions (${doc.production.length})`, "");
  L.push(Object.keys(counts).sort().map((k) => `${k}: ${counts[k]}`).join(" · "), "");
  L.push("| Network | Family | Chain ID | Decision | Requested | Effective | Reason | Reviewer |");
  L.push("|---|---|---|---|---|---|---|---|");
  for (const r of doc.production) {
    L.push(`| ${esc(r.network)} | ${r.family} | ${esc(cell(r.chain_id))} | ${r.decision} | \`${r.requested_source}\` | \`${r.effective_source}\` | \`${r.reason}\` | ${r.reviewer ?? "unassigned"} |`);
  }
  L.push("", "### Per-network detail", "");
  for (const r of doc.production) {
    L.push(`#### ${r.network}`, "");
    for (const k of ["genesis", "client", "source_mode", "method_set", "finality", "trust", "history", "gap_handling", "recovery", "rights", "cost_status", "reopen_condition"]) {
      L.push(`- **${k}:** ${esc(cell(r[k]))}`);
    }
    L.push("");
  }
  L.push("## Test namespaces (never production)", "");
  L.push("| Namespace | Network | Chain ID | Purpose |", "|---|---|---|---|");
  for (const t of doc.test_namespaces) L.push(`| ${t.namespace} | ${esc(t.network)} | ${esc(cell(t.chain_id))} | ${esc(t.purpose)} |`);
  L.push("", "## Node families", "");
  L.push("Running any of these clients is node hosting, which the strict policy excludes on Cloudflare. Vendor figures are recorded only with a dated link; `unverified` means no reviewer has dated one yet, and `not applicable` is the owner's decision D04 for clients that cannot be hosted here.", "");
  L.push("| Family | Clients | RAM | Persistent disk | Peer transport | Resync | Operator | Vendor links |");
  L.push("|---|---|---|---|---|---|---|---|");
  for (const f of doc.node_families) {
    const links = f.vendor_links.length ? f.vendor_links.map((l) => `${l.url} (checked ${l.checked_on ?? "never"})`).join("; ") : "none recorded";
    L.push(`| ${f.family} | ${esc(f.clients)} | ${esc(cell(f.ram))} | ${esc(cell(f.persistent_disk))} | ${esc(cell(f.peer_transport))} | ${esc(cell(f.resync))} | ${esc(cell(f.operator))} | ${esc(links)} |`);
  }
  L.push("");
  return L.join("\n");
}
