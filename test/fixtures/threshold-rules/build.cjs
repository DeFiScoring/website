// Synthetic answers for the #227 contract, used by test/threshold-rule.mjs and
// test/threshold-rule-a11y.cjs. One synthetic user, no customer data. Rule
// rows carry the #221 read model (state, coverage, gap_since, last_reason,
// last_tick_at) from docs/data-contracts/alert-state.md (PR #298).
"use strict";
const fs = require("node:fs");
const path = require("node:path");

function build(fixDir) {
  const rows = ["fungible", "rwa"].flatMap((c) => JSON.parse(fs.readFileSync(path.join(fixDir, `rankings-${c}-2026-12-01.json`), "utf8")).rows);
  const id = (sym, not) => rows.find((r) => r.symbol === sym && !(not && not.test(r.name))).asset_id;
  const AUR = id("AUR", /Bridged/), FLX = id("FLX"), CVO = id("CVO");
  const metrics = {
    asset: [
      { key: "rating.value", label: "Overall risk severity", unit: "/100", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 100, default_trigger: 60, default_clear: 55, live: true,
        description: "The asset's published severity, 0 to 100." },
      { key: "dimension.market_liquidity", label: "Market liquidity severity", unit: "/100", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 100, default_trigger: 70, default_clear: 65, live: true,
        description: "The market liquidity dimension of the published rating." },
      { key: "coverage", label: "Evidence coverage", unit: "%", direction: "lower_is_more_risk", comparators: ["below"], min: 0, max: 100, default_trigger: 80, default_clear: 85, live: true,
        description: "Share of the model's inputs with usable evidence." },
    ],
    asset_watchlist: [
      { key: "rating.value", label: "Overall risk severity (any asset on the list)", unit: "/100", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 100, default_trigger: 60, default_clear: 55, live: true },
    ],
    portfolio: [],
  };
  const channels = [{ id: "ch_email", kind: "email", label: "Email (verified)", verified: true }, { id: "ch_tg", kind: "telegram", label: "Telegram", verified: false }];
  const rule = (o) => Object.assign({ subject_type: "asset", unit: "/100", comparator: "above", dwell: null, channels: ["ch_email"], notify_coverage_loss: true, status: "active",
    coverage: "ok", gap_since: null, last_reason: null, last_tick_at: "2026-12-09T00:00:00Z", state_since: "2026-12-01T00:00:00Z" }, o);
  const rules = [
    rule({ id: "rule_armed", subject_id: AUR, subject_name: "Aurelia", metric: "rating.value", metric_label: "Overall risk severity", trigger: 60, clear: 55, state: "armed", last_value: 18, last_observed_at: "2026-12-01T00:00:00Z" }),
    rule({ id: "rule_breached", subject_id: CVO, subject_name: "Corvid Oracle", metric: "dimension.market_liquidity", metric_label: "Market liquidity severity", trigger: 50, clear: 45, state: "breached", last_value: 58, last_observed_at: "2026-12-01T00:00:00Z" }),
    rule({ id: "rule_nodata", subject_id: FLX, subject_name: "Fluxion", metric: "rating.value", metric_label: "Overall risk severity", trigger: 70, clear: 65, state: "cleared", coverage: "lost",
      gap_since: "2026-12-01T00:00:00Z", last_reason: "override_withholding", last_value: 64, last_observed_at: "2026-11-24T00:00:00Z" }),
    rule({ id: "rule_paused", subject_type: "asset_watchlist", subject_id: "awl_demo_core", subject_name: "Core holdings", metric: "rating.value", metric_label: "Overall risk severity", trigger: 80, clear: 75, state: "armed", status: "paused", last_value: 64, last_observed_at: "2026-12-01T00:00:00Z" }),
    rule({ id: "rule_new", subject_id: AUR, subject_name: "Aurelia", metric: "coverage", metric_label: "Evidence coverage", unit: "%", comparator: "below", trigger: 80, clear: 85, state: "armed", last_tick_at: null, last_value: null, last_observed_at: null, state_since: null }),
  ];
  const dryRun = { replay: true, available: true, from: "2026-11-24T00:00:00Z", to: "2026-12-01T00:00:00Z", snapshots: 2, changes: 1,
    events: [{ at: "2026-12-01T00:00:00Z", type: "breached", value: 64 }] };
  return { ids: { AUR, FLX, CVO }, metrics, channels, rules, dryRun,
    rulesAnswer: { rules, channels, quota: { key: "alerts.rules", used: rules.length, limit: 10 } } };
}
module.exports = { build };
