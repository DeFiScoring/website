// Synthetic distribution fixture (#797–#800). Book North / client C-017 and
// evidence EX-104 come from the #713 design fixture: collateral USD 12,500,
// debt 8,000, liquidation threshold 80%, HF 1.25; −15% → 1.0625. Every
// identifier is invented. No real address, customer or price.
import { opaqueSubjectId } from "../../../worker/lib/ratings-v2.js";
import { hashOf } from "../../../worker/lib/pi-hash.js";

export const T0 = Date.parse("2026-12-15T12:00:00Z");
export const SALT = "fixture-salt-not-secret";
const H = 3600_000;

export function buildStore({ environment = "sandbox", checkedAt = T0 + 2 * H } = {}) {
  const sid = (kind, id) => opaqueSubjectId(kind, id, SALT);
  const S = {
    asset: sid("asset", "ast_fixture_usdx"),
    protocol: sid("protocol", "pro_fixture_lend"),
    wallet: sid("wallet", "fixture-wallet-north-1"),
    position: sid("position", "P-01"),
    positionP02: sid("position", "P-02"),
    otherBookPosition: sid("position", "S-09"),
    otherTenantWallet: sid("wallet", "fixture-wallet-other-tenant"),
    unfinalPosition: sid("position", "P-04"),
    leakyPosition: sid("position", "P-05"),
  };
  const ev = (id, o) => ({ id, digest: hashOf({ id, ...o }), final: true, method: { id: "hf-demo", version: "1" },
    block: 24_000_000, deployment: "dep_fixture_lend_eth", captured_at: T0, exclusions: [], inputs: [], ...o });
  const EX104 = "ev_0000000000000104";
  const evidence = new Map([
    [EX104, ev(EX104, { book: "book_north", subject: S.position, revision: "rev-p01-2",
      position: { collateral_usd: "12500", debt_usd: "8000", liquidation_threshold: "0.8" },
      inputs: [{ name: "collateral_usd", value: "12500", unit: "USD" }, { name: "debt_usd", value: "8000", unit: "USD" },
        { name: "liquidation_threshold", value: "0.8", unit: "ratio" }],
      exclusions: ["P-02: oracle price missing", "P-03: Base not supported"] })],
    ["ev_00000000000000a1", ev("ev_00000000000000a1", { book: null, subject: S.asset, revision: "rev-a-1" })],
    ["ev_00000000000000a2", ev("ev_00000000000000a2", { book: null, subject: S.asset, revision: "rev-a-2" })],
    ["ev_00000000000000b1", ev("ev_00000000000000b1", { book: null, subject: S.protocol, revision: "rev-pr-1" })],
    ["ev_00000000000000c1", ev("ev_00000000000000c1", { book: "book_north", subject: S.wallet, revision: "rev-w-1" })],
    ["ev_00000000000000d1", ev("ev_00000000000000d1", { book: "book_south", subject: S.otherBookPosition, revision: "rev-s-1",
      position: { collateral_usd: "1000", debt_usd: "500", liquidation_threshold: "0.8" } })],
    ["ev_00000000000000e1", ev("ev_00000000000000e1", { book: "book_north", subject: S.unfinalPosition, revision: "rev-p04-1", final: false,
      position: { collateral_usd: "100", debt_usd: "50", liquidation_threshold: "0.8" } })],
    // Evidence filed under the other book but pointed to from a North position.
    ["ev_00000000000000f1", ev("ev_00000000000000f1", { book: "book_south", subject: S.leakyPosition, revision: "rev-p05-1",
      position: { collateral_usd: "100", debt_usd: "50", liquidation_threshold: "0.8" } })],
  ]);
  const base = { scale: "0-100", direction: "higher_is_safer", method: { id: "fixture-rating", version: "2.0" }, observed_at: T0 - H,
    block: 24_000_000, deployment: "dep_fixture_lend_eth", sources: [{ id: "src_fixture_chain", class: "chain", raw_upstream: { secret: "x" } }],
    raw_upstream: { body: "<upstream bytes>" }, internal_notes: "fixture private note" };
  const ratings = new Map([
    [S.asset, [
      { ...base, revision: "rev-a-1", status: "approved", value: "71.5", published_at: T0 - 48 * H, superseded_at: T0 - 24 * H, superseded_by: "rev-a-2", evidence_id: "ev_00000000000000a1",
        components: [{ name: "liquidity", value: "70" }, { name: "governance", value: "73" }], assessed: { assessed: "100", total: "100", unit: "percent" }, reason_codes: [] },
      { ...base, revision: "rev-a-2", status: "approved", value: "68.25", published_at: T0 - 24 * H, evidence_id: "ev_00000000000000a2",
        components: [{ name: "liquidity", value: "66.5" }, { name: "governance", value: null, reason: "not-recorded" }],
        assessed: { assessed: "50", total: "100", unit: "percent" }, reason_codes: ["component_unavailable"] },
    ]],
    [S.protocol, [{ ...base, revision: "rev-pr-1", status: "unavailable", value: null, unavailable_reason: "insufficient", published_at: T0 - 10 * H,
      evidence_id: "ev_00000000000000b1", components: [], assessed: { assessed: "0", total: "4", unit: "deployments" }, reason_codes: ["insufficient_coverage"] }]],
    [S.wallet, [{ ...base, revision: "rev-w-1", status: "approved", value: "55", published_at: T0 - 5 * H, evidence_id: "ev_00000000000000c1",
      components: [{ name: "concentration", value: "40" }], assessed: { assessed: "9500", total: "12500", unit: "USD" }, reason_codes: ["partial_pricing"] }]],
    [S.position, [
      { ...base, revision: "rev-p01-1", status: "approved", value: "62", scale: "0-100", published_at: T0 - 30 * H, superseded_at: T0 - 6 * H, superseded_by: "rev-p01-2", evidence_id: EX104, components: [], reason_codes: [] },
      { ...base, revision: "rev-p01-2", status: "approved", value: "60", published_at: T0 - 6 * H, evidence_id: EX104, components: [],
        assessed: { assessed: "12500", total: "12500", unit: "USD" }, reason_codes: [] },
    ]],
    [S.otherBookPosition, [{ ...base, revision: "rev-s-1", status: "approved", value: "80", published_at: T0 - 6 * H, evidence_id: "ev_00000000000000d1", components: [], reason_codes: [] }]],
    [S.unfinalPosition, [{ ...base, revision: "rev-p04-1", status: "approved", value: "50", published_at: T0 - 6 * H, evidence_id: "ev_00000000000000e1", components: [], reason_codes: [] }]],
    [S.leakyPosition, [{ ...base, revision: "rev-p05-1", status: "approved", value: "50", published_at: T0 - 6 * H, evidence_id: "ev_00000000000000f1", components: [], reason_codes: [] }]],
  ]);
  const subjects = new Map([
    [S.asset, { kind: "asset", book: null }], [S.protocol, { kind: "protocol", book: null }],
    [S.wallet, { kind: "wallet", book: "book_north" }], [S.position, { kind: "position", book: "book_north" }],
    [S.positionP02, { kind: "position", book: "book_north" }],
    [S.otherBookPosition, { kind: "position", book: "book_south" }],
    [S.otherTenantWallet, { kind: "wallet", book: "book_east" }],
    [S.unfinalPosition, { kind: "position", book: "book_north" }],
    [S.leakyPosition, { kind: "position", book: "book_north" }],
  ]);
  const books = new Map([
    ["book_north", { id: "book_north", tenant: "ten_fixture_a" }],
    ["book_south", { id: "book_south", tenant: "ten_fixture_a" }],
    ["book_east", { id: "book_east", tenant: "ten_fixture_b" }],
  ]);
  const reports = new Map([["rev-p01-2", { report_id: "rpt_fixture_north_1", book: "book_north", version: 3, status: "published",
    artifact: { file: "north-q4.pdf", bytes: "<pdf bytes>" }, notes: "fixture advisor note", client: "C-017", stress: { "-15": "1.0625", "-20": "1", "-25": "0.9375" } }]]);
  return { S, EX104, store: { environment, subjects, books, ratings, evidence, reports, publication: { checked_at: checkedAt, revision: "pub-42" } } };
}

/** In-memory quota counter. `lost: true` simulates a counter that cannot be read. */
export function quotaCounter({ limit = 100, lost = false, windowS = 60 } = {}) {
  // The limit counts per customer (quota_id); `used` shows which key or connection used it.
  const used = new Map(), spent = new Map();
  return {
    used, spent,
    consume({ key_id, quota_id }) {
      if (lost) throw new Error("counter unavailable");
      const n = spent.get(quota_id) || 0;
      if (n >= limit) return { ok: false, retry_after_s: windowS };
      spent.set(quota_id, n + 1);
      used.set(key_id, (used.get(key_id) || 0) + 1);
      return { ok: true, remaining: limit - n - 1 };
    },
  };
}

export const AUTH_A = Object.freeze({ tenant: "ten_fixture_a", key_id: "key_fixture_1", env: "sandbox",
  scopes: ["ratings:read", "evidence:read", "stress:run"], books: ["book_north"] });
