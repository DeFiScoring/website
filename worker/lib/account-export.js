// Account export (#255). The signed-in account's own data, gathered for
// GET /api/account/export. The owner decided on 2026-12-15 that the export
// includes personal-feature data (watched wallets, alerts, API key metadata,
// portfolios) as well as sign-in identities and wallets.
//
// Rules:
// - Every section names its columns. Secrets and internals are never selected:
//   API key hashes, alert-channel verification tokens and signing secrets,
//   SIWE signatures, session rows, Stripe identifiers and metadata, delivery
//   internals (row_json, error_message) and import file hashes.
// - A section that cannot be read is reported in `unavailable` and `complete`
//   is false. It is never shown as an empty list (a failed read is not "you
//   have none").
// - Wallet-keyed records (health scores, watchlists, votes, intel events) are
//   in the address export (?address=). Staff notes about an account
//   (admin_notes) are not included; that is a separate owner decision.
//
// Every table with a user_id column must appear in SECTIONS or in
// NOT_EXPORTED; test/account-export.mjs fails when a new one is in neither.

const parse = (v) => {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { return v; }
};

export const NOT_EXPORTED = {
  users: "the profile is exported from the session's user record",
  sessions: "session records are credentials, not account data",
  admin_notes: "staff notes; inclusion is a separate owner decision (#255)",
  wallet_proof_challenges: "one-use proof-of-control challenges are nonces, like sessions; each verified outcome is exported under wallet_proofs and the membership history (#846)",
};

// key → { tables it covers, read(db, userId) → value }
export const SECTIONS = {
  sign_in_identities: {
    tables: ["account_identities"],
    read: async (db, u) => all(db, "SELECT provider, subject FROM account_identities WHERE user_id = ? ORDER BY provider", u),
  },
  linked_wallets: {
    tables: ["wallet_connections"],
    read: async (db, u) => all(db, "SELECT wallet_address, label, is_primary, connected_at FROM wallet_connections WHERE user_id = ? ORDER BY wallet_address", u),
  },
  subscription: {
    tables: ["subscriptions"],
    read: async (db, u) => (await db.prepare(
      "SELECT tier, status, current_period_end, cancel_at_period_end, created_at, updated_at FROM subscriptions WHERE user_id = ?",
    ).bind(u).first()) || null,
  },
  quotas: {
    tables: ["tier_quotas"],
    read: async (db, u) => all(db, "SELECT quota_key, used, window_start, window_end FROM tier_quotas WHERE user_id = ? ORDER BY quota_key", u),
  },
  watched_wallets: {
    tables: ["watched_wallets"],
    read: async (db, u) => all(db, "SELECT wallet, label, created_at FROM watched_wallets WHERE user_id = ? ORDER BY created_at, wallet", u),
  },
  alert_rules: {
    tables: ["alert_rules"],
    read: async (db, u) => (await all(db,
      "SELECT id, wallet_address, kind, params_json, channels_json, is_active, cooldown_secs, last_fired_at, last_value, created_at, updated_at FROM alert_rules WHERE user_id = ? ORDER BY created_at, id", u,
    )).map(({ params_json, channels_json, ...r }) => ({ ...r, params: parse(params_json), channels: parse(channels_json) })),
  },
  alert_channels: {
    tables: ["alert_channels"],
    read: async (db, u) => all(db, "SELECT id, kind, destination, label, is_verified, created_at, verified_at FROM alert_channels WHERE user_id = ? ORDER BY created_at, id", u),
  },
  alert_deliveries: {
    tables: ["alert_deliveries"],
    read: async (db, u) => (await all(db,
      "SELECT id, rule_id, channel_id, fired_at, status, delivered_at, reason, payload_json FROM alert_deliveries WHERE user_id = ? ORDER BY fired_at, id", u,
    )).map(({ payload_json, ...r }) => ({ ...r, payload: parse(payload_json) })),
  },
  api_keys: {
    tables: ["api_keys", "api_key_usage"],
    read: async (db, u) => {
      const keys = await all(db, "SELECT id, name, prefix, created_at, last_used_at, revoked_at FROM api_keys WHERE user_id = ? ORDER BY created_at, id", u);
      const usage = await all(db,
        "SELECT g.key_id, g.day, g.requests FROM api_key_usage g JOIN api_keys k ON k.id = g.key_id WHERE k.user_id = ? ORDER BY g.day", u);
      return keys.map((k) => ({ ...k, usage: usage.filter((g) => g.key_id === k.id).map(({ day, requests }) => ({ day, requests })) }));
    },
  },
  portfolios: {
    tables: ["portfolios", "portfolio_sources", "portfolio_positions", "portfolio_import_runs", "portfolio_membership_events", "wallet_proofs"],
    read: async (db, u) => {
      const pfs = await all(db, "SELECT id, name, base_currency, created_at, updated_at FROM portfolios WHERE user_id = ? ORDER BY created_at, id", u);
      const owned = "SELECT id FROM portfolios WHERE user_id = ?";
      const sources = await all(db, `SELECT id, portfolio_id, type, ref, label, created_at FROM portfolio_sources WHERE portfolio_id IN (${owned}) ORDER BY created_at, id`, u);
      const positions = await all(db, `SELECT position_id, portfolio_id, source_id, run_id, holder_ref, chain, asset_id, raw_ref, quantity, read, label, as_of, provenance_json, created_at FROM portfolio_positions WHERE portfolio_id IN (${owned}) ORDER BY created_at, position_id`, u);
      const runs = await all(db, `SELECT id, portfolio_id, source_id, status, created_at, confirmed_at FROM portfolio_import_runs WHERE portfolio_id IN (${owned}) ORDER BY created_at, id`, u);
      // Membership history and verified proofs (#844, #846, migration 0056).
      const events = await all(db, `SELECT portfolio_id, seq, op, account_id, source, purpose, role, flags_json, proof_json, effective_at, known_at, reverts, recorded_at FROM portfolio_membership_events WHERE portfolio_id IN (${owned}) ORDER BY portfolio_id, seq`, u);
      const proofs = await all(db, `SELECT proof_id, portfolio_id, account_id, network, purpose, kind, generation, verified_at, expires_at, policy, effective_block, used_at, used_seq FROM wallet_proofs WHERE user_id = ? ORDER BY verified_at, proof_id`, u);
      const of = (rows, id) => rows.filter((r) => r.portfolio_id === id).map(({ portfolio_id, ...r }) => r);
      return pfs.map((p) => ({
        ...p,
        sources: of(sources, p.id),
        positions: of(positions, p.id).map(({ provenance_json, ...r }) => ({ ...r, provenance: parse(provenance_json) })),
        import_runs: of(runs, p.id),
        membership: of(events, p.id).map(({ flags_json, proof_json, ...r }) => ({ ...r, flags: parse(flags_json), proof: proof_json === null ? null : parse(proof_json) })),
        wallet_proofs: of(proofs, p.id),
      }));
    },
  },
  // Asset watchlists (#226, migration 0060): canonical asset ids and notes.
  asset_watchlists: {
    tables: ["asset_watchlists", "asset_watchlist_items"],
    read: async (db, u) => {
      const lists = await all(db, "SELECT id, name, created_at, updated_at FROM asset_watchlists WHERE user_id = ? ORDER BY created_at, id", u);
      const items = await all(db, "SELECT i.list_id, i.asset_id, i.note, i.added_at, i.added_snapshot_id FROM asset_watchlist_items i JOIN asset_watchlists l ON l.id = i.list_id WHERE l.user_id = ? ORDER BY i.added_at, i.asset_id", u);
      return lists.map((l) => ({ ...l, items: items.filter((i) => i.list_id === l.id).map(({ list_id, ...i }) => i) }));
    },
  },
  // Lists are arrays here so an empty result is [] and only a failed read is null.
  asset_watchlist_visits: {
    tables: ["asset_watchlist_visits"],
    read: async (db, u) => all(db, "SELECT last_visit_at, previous_visit_at FROM asset_watchlist_visits WHERE user_id = ?", u),
  },
  // Threshold rules on assets, watchlists and portfolios (#227, migration 0060).
  // Channel ids only; destinations are in alert_channels above.
  subject_alert_rules: {
    tables: ["subject_alert_rules"],
    read: async (db, u) => (await all(db,
      "SELECT id, target_type AS subject_type, target_id AS subject_id, metric, comparator, trigger_level, clear_level, dwell_json, channels_json, notify_coverage_loss, status, version, state, coverage, state_since, last_value, last_observed_at, created_at, updated_at FROM subject_alert_rules WHERE user_id = ? ORDER BY created_at, id", u,
    )).map(({ dwell_json, channels_json, trigger_level, clear_level, ...r }) => ({ ...r, trigger: trigger_level, clear: clear_level, dwell: dwell_json === null ? null : parse(dwell_json), channels: parse(channels_json) })),
  },
  // Quiet period and per-channel overrides (#228, migration 0060).
  alert_preferences: {
    tables: ["alert_preferences"],
    read: async (db, u) => (await all(db, "SELECT prefs_json, version, updated_at FROM alert_preferences WHERE user_id = ?", u))
      .map(({ prefs_json, ...r }) => ({ prefs: parse(prefs_json), ...r })),
  },
  // Saved views (#233, migration 0064): names and screen parameters.
  saved_views: {
    tables: ["saved_views"],
    read: async (db, u) => (await all(db, "SELECT id, kind, name, params_json, params_schema_version, pin_mode, pinned_as_of, pinned_snapshot_id, is_default, last_opened_at, created_at, updated_at FROM saved_views WHERE user_id = ? ORDER BY created_at, id", u))
      .map(({ params_json, is_default, ...r }) => ({ ...r, params: parse(params_json), is_default: is_default === 1 })),
  },
  // Portfolio snapshot jobs with every sealed version (#847, migration 0069).
  portfolio_snapshots: {
    tables: ["portfolio_view_jobs", "portfolio_views"],
    read: async (db, u) => {
      const jobs = await all(db, "SELECT job_id, portfolio_id, membership_version, cutoff, policy_revision, policy_json, snapshot_json, required_json, created_at FROM portfolio_view_jobs WHERE user_id = ? ORDER BY cutoff, job_id", u);
      const views = await all(db, "SELECT job_id, seq, view_hash, status, supersedes, view_json, sealed_at FROM portfolio_views WHERE job_id IN (SELECT job_id FROM portfolio_view_jobs WHERE user_id = ?) ORDER BY job_id, seq", u);
      return jobs.map(({ policy_json, snapshot_json, required_json, ...j }) => ({ ...j, policy: parse(policy_json), snapshot: parse(snapshot_json), required: parse(required_json),
        views: views.filter((v) => v.job_id === j.job_id).map(({ job_id, view_json, ...v }) => ({ ...v, view: parse(view_json) })) }));
    },
  },
  // Stored look-through and scenario runs (#230, #231, migration 0066).
  portfolio_risk_runs: {
    tables: ["portfolio_lookthrough_runs", "portfolio_exposures", "scenario_runs"],
    read: async (db, u) => {
      const owned = "SELECT id FROM portfolios WHERE user_id = ?";
      const runs = await all(db, `SELECT id, portfolio_id, lookthrough_id, contract_version, as_of, registry_version, price_snapshot_id, currency, max_depth, totals_json, created_at FROM portfolio_lookthrough_runs WHERE portfolio_id IN (${owned}) ORDER BY as_of, id`, u);
      const legs = await all(db, `SELECT run_id, leg_index, position_id, source_id, chain, path, underlying_id, direct, value, status, reason FROM portfolio_exposures WHERE run_id IN (SELECT id FROM portfolio_lookthrough_runs WHERE portfolio_id IN (${owned})) ORDER BY run_id, leg_index`, u);
      const scenarios = await all(db, "SELECT portfolio_id, lookthrough_run_id, run_json, created_at FROM scenario_runs WHERE user_id = ? ORDER BY created_at, id", u);
      return [
        ...runs.map(({ totals_json, ...r }) => ({ type: "lookthrough", ...r, totals: parse(totals_json), exposures: legs.filter((l) => l.run_id === r.id).map(({ run_id, direct, ...l }) => ({ ...l, direct: direct === 1 })) })),
        ...scenarios.map(({ run_json, ...r }) => ({ type: "scenario", ...r, run: parse(run_json) })),
      ];
    },
  },
  // Stored reports (#234, migration 0072): each report as made, and what was done with it.
  stored_reports: {
    tables: ["report_records", "report_record_events"],
    read: async (db, u) => {
      const events = await all(db, "SELECT report_id, action, at FROM report_record_events WHERE owner_user_id = ? ORDER BY report_id, seq", u);
      return (await all(db, "SELECT id, type, subject_type, subject_id, inputs_json, snapshot_schema, snapshot_json, content_hash, created_at, expires_at, deleted_at FROM report_records WHERE owner_user_id = ? ORDER BY created_at, id", u))
        .map(({ inputs_json, snapshot_json, ...r }) => ({ ...r, inputs: parse(inputs_json), snapshot: parse(snapshot_json), history: events.filter((e) => e.report_id === r.id).map(({ report_id, ...e }) => e) }));
    },
  },
  // Pro reports (#779 to #782, migration 0070). Whole books the member owns;
  // in another owner's book only the member's own access. Never a link token's
  // digest, an object key, a signature or another member's id.
  report_books: {
    tables: ["pro_books", "pro_reviews", "pro_issued", "pro_corrections", "pro_access_grants"],
    read: async (db, u) => {
      const books = await all(db, "SELECT book_id, kind, client_alias, purpose, created_at FROM pro_books WHERE owner_user_id = ? ORDER BY created_at, book_id", u);
      const of = (sql) => all(db, sql, u);
      const mine = "book_id IN (SELECT book_id FROM pro_books WHERE owner_user_id = ?)";
      const reviews = await of(`SELECT book_id, review_id, revision_digest, state, version, updated_at FROM pro_reviews WHERE ${mine} ORDER BY updated_at, review_id`);
      const issued = await of(`SELECT book_id, artifact_id, revision_digest, format, sha256, status, replaced_by, issued_at FROM pro_issued WHERE ${mine} ORDER BY issued_at, artifact_id`);
      const corrections = await of(`SELECT i.book_id, c.artifact_id, c.replacement_id, c.kind, c.reason, c.at FROM pro_corrections c JOIN pro_issued i ON i.artifact_id = c.artifact_id WHERE i.${mine} ORDER BY c.at, c.correction_id`);
      const links = await of(`SELECT book_id, artifact_id, recipient_ref, expires_at, revoked_at, created_at FROM pro_access_grants WHERE ${mine} ORDER BY created_at, artifact_id`);
      const by = (rows, id) => rows.filter((r) => r.book_id === id).map(({ book_id, ...r }) => r);
      return books.map((b) => ({ ...b, reviews: by(reviews, b.book_id), issued_copies: by(issued, b.book_id), corrections: by(corrections, b.book_id), recipient_links: by(links, b.book_id) }));
    },
  },
  // Policies and limit exceptions of the member's own books (#827, migration
  // 0085). Another member is named by role only, never by id.
  report_book_policies: {
    tables: ["pro_policy_revisions", "pro_policy_exceptions", "pro_policy_exception_events"],
    read: async (db, u) => {
      const who = (id) => (id === null ? null : id === u ? "you" : "another member");
      const mine = "book_id IN (SELECT book_id FROM pro_books WHERE owner_user_id = ?)";
      const revisions = await all(db, `SELECT * FROM pro_policy_revisions WHERE ${mine} ORDER BY book_id, policy_id, version`, u);
      const exceptions = await all(db, `SELECT * FROM pro_policy_exceptions WHERE ${mine} ORDER BY created_at, exception_id`, u);
      const events = await all(db, `SELECT v.* FROM pro_policy_exception_events v JOIN pro_policy_exceptions e ON e.exception_id = v.exception_id WHERE e.book_id IN (SELECT book_id FROM pro_books WHERE owner_user_id = ?) ORDER BY v.exception_id, v.row_version`, u);
      return revisions.map((r) => {
        const { owner, ...policy } = parse(r.policy_json);
        return { book_id: r.book_id, policy: { ...policy, owner: who(owner) }, policy_digest: r.policy_digest, proposed_by: who(r.proposed_by), proposed_at: r.proposed_at, accepted_by: who(r.accepted_by), accepted_at: r.accepted_at,
          exceptions: exceptions.filter((e) => e.book_id === r.book_id && e.policy_id === r.policy_id && e.policy_version === r.version).map((e) => ({
            exception_id: e.exception_id, group_key: e.group_key, state: e.state, assigned_to: who(e.assigned_to), expires_at: e.expires_at, evidence_ids: parse(e.evidence_json),
            history: events.filter((v) => v.exception_id === e.exception_id).map((v) => ({ action: v.action, by: who(v.actor_user_id), role: v.role, reason: v.reason, at: v.at })) })) };
      });
    },
  },
  report_book_access: {
    tables: ["pro_mandates"],
    read: (db, u) => all(db, "SELECT book_id, role, purpose, expires_at, revoked_at, created_at FROM pro_mandates WHERE user_id = ? ORDER BY created_at, mandate_id", u),
  },
  report_consents: {
    tables: ["pro_consent_receipts"],
    read: (db, u) => all(db, "SELECT receipt_id, book_id, scope, text_digest, granted_at, revoked_at FROM pro_consent_receipts WHERE user_id = ? ORDER BY granted_at, receipt_id", u),
  },
  report_schedules: {
    tables: ["pro_schedules"],
    read: (db, u) => all(db, "SELECT schedule_id, book_id, cadence, tz, template_id, state, paused_reason, last_success_cutoff, created_at, updated_at FROM pro_schedules WHERE owner_user_id = ? ORDER BY created_at, schedule_id", u),
  },
  // Kept outside the portfolio rows so a restored book can be reconciled
  // (#844); it outlives a deleted portfolio, so it is its own section.
  // Shared observations (#848, migration 0059): what each book subscribes to
  // and what was projected to it. The shared jobs and observations are public
  // read results with no owner, so they are not account data.
  observation_subscriptions: {
    tables: ["shared_observation_subscriptions"],
    read: (db, u) => all(db, "SELECT portfolio_id, account_id, membership_version, alerting, created_at FROM shared_observation_subscriptions WHERE user_id = ? ORDER BY portfolio_id, account_id", u),
  },
  observation_projections: {
    tables: ["shared_observation_projections"],
    read: async (db, u) => (await all(db, "SELECT obs_id, portfolio_id, membership_version, outcome, dropped_reason, alerts_json, ai_run_json, ai_skipped, projected_at FROM shared_observation_projections WHERE user_id = ? ORDER BY projected_at, obs_id, portfolio_id", u))
      .map(({ alerts_json, ai_run_json, ...r }) => ({ ...r, alerts: parse(alerts_json), ai_run: ai_run_json === null ? null : parse(ai_run_json) })),
  },
  membership_removals: {
    tables: ["portfolio_membership_removals"],
    read: (db, u) => all(db, "SELECT portfolio_id, account_id, seq, effective_at, known_at, recorded_at FROM portfolio_membership_removals WHERE user_id = ? ORDER BY known_at, portfolio_id, seq", u),
  },
};

async function all(db, sql, ...binds) {
  const r = await db.prepare(sql).bind(...binds).all();
  return (r && r.results) || [];
}

/**
 * Gather the export for one account. Returns
 * { ...sections, complete, unavailable: [section keys], not_included: [...] }.
 */
export async function collectAccountExport(db, userId) {
  const out = {};
  const unavailable = [];
  for (const [key, section] of Object.entries(SECTIONS)) {
    try {
      out[key] = await section.read(db, userId);
    } catch {
      out[key] = null;
      unavailable.push(key);
    }
  }
  return {
    ...out,
    complete: unavailable.length === 0,
    unavailable,
    not_included: [
      "Wallet-keyed records (health scores, watchlists, community votes, intel events): use the address export, GET /api/account/export?address=0x…",
      "Staff notes about the account",
      "Credentials: session records, API key hashes, alert-channel tokens and secrets, wallet signatures",
    ],
  };
}
