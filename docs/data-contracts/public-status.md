# Public service status and held scores (#820)

Contract version: **1** · Modules: `worker/lib/public-status.js`, `worker/handlers/v1/status.js`, `assets/js/pro/trust.js` · Tests: `test/lib/public-status-checks.mjs` (run by `test/job-lag.mjs`), `test/trust-a11y.cjs`

The website can be up while a price feed or scoring has stopped. This contract says what a visitor may read about that, and what happens to scores meanwhile.

**Off by default.** Nothing below happens unless `PUBLIC_STATUS_ENABLED` is exactly `"true"`. Without it the route is the usual typed 404, the trust page shows Unknown, and every score is drawn as before. No migration is needed. To switch it off again, unset the variable. `public_status` in `_config.yml` shows the Trust center link in the site footer; set it together with the variable (`test/facts.mjs` fails when the committed values differ).

## Route

`GET /api/v1/status` needs no session. It uses the v1 read envelope and is never cached.

```json
{ "data": {
    "components": [
      { "component": "price_feeds", "state": "unknown", "last_verified_at": null, "checked_at": null, "max_age_s": null },
      { "component": "chain_reads", "state": "unknown", "last_verified_at": null, "checked_at": null, "max_age_s": null },
      { "component": "scoring", "state": "stopped", "last_verified_at": "2026-12-10T10:59:00.000Z", "checked_at": "2026-12-10T12:00:00.000Z", "max_age_s": 2700 }
    ],
    "current_scores_held": true,
    "held_since_verified_at": "2026-12-10T10:59:00.000Z" },
  "status": "partial" }
```

- `state` is `ok`, `degraded`, `stopped` or `unknown`.
- `last_verified_at` is the last time the component was seen working. It is null when that is not known, also for a stop that has outlived the stored history.
- `checked_at` is the age of the evidence. A reader treats a component as unknown once that is older than `max_age_s`.
- The top-level `status` is `populated` when every component has evidence, `partial` when some do and `none-yet` when none do.

The answer never names a job, a source, a count, an error, a reason or a wallet.

## Evidence

Nothing is probed for this read. It uses what other parts of the Worker have stored.

| Component | Evidence | `stopped` when |
|---|---|---|
| `scoring` | runs of the scheduled `rescore` job (`job_runs`, #148) | no run, or no finished run, for three schedules (45 minutes); only failures for that long; or the operator listed the job in `DISABLED_JOBS` |
| `price_feeds`, `chain_reads` | feed monitor results (`source_probe_results`, #201) | every configured source of that component is failing, misconfigured, refusing us or answering in the wrong shape |

A source counts for a component when its entry in the monitor plan has `component: "price_feeds"` or `"chain_reads"`. The built-in plan is empty and the monitor is off, so **today only `scoring` can have evidence**. The other two stay unknown until the plan is filled and the monitor runs (#193, #195, #204).

Missing, unreadable or late evidence is `unknown`. It is never read as `ok`, and never as a stop.

## Held scores

A score is held when price feeds or scoring are `stopped`. `unknown` and `degraded` do not hold a score.

| Surface | Held by | What it shows |
|---|---|---|
| Badge, share card, share page | price feeds or scoring | "Paused" and the date of the last score. No number. `cache-control: no-store` and `x-defiscoring-data-status: stale`. |
| `GET /api/wallet-score`, `POST /api/health-score` | price feeds | The answer is unchanged and gains `current_score_hold: { reason: "price_feed_stopped", last_verified_at }`. |
| Dashboard, score page, health score widget | the `current_score_hold` above | "Current scores are paused", and no number, share link or gauge. |

- Score answers are computed on request, so stopped scheduled scoring does not hold them.
- Score history stays visible. Each point has its own date.
- A wallet with no stored score still says that it has no scan.
- Badges ask at most once a minute per Worker instance, so a stop or a recovery can take a minute to show, plus up to five minutes for copies that were cached before the stop.
- An image already saved or cached by another site cannot be recalled.
