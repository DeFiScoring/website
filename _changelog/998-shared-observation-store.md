## Unreleased — Shared observation jobs on D1: storage, scheduler and watchdog (#998, #848)

Migration `0059_shared_observations.sql`, additive. Nothing calls it yet:
no cron, route or flag, and nothing reads a chain.

- Several portfolios watching one address share one public read job. A job
  holds only the read parameters: it has no tenant, portfolio, rule or payer,
  so a shared fetch cannot carry one subscriber's rights or charges to another.
- Each observation is projected to each subscribed portfolio separately, from
  that portfolio's own membership, rules and AI authorization at that moment.
  A portfolio that stops watching during a refresh is dropped, with the reason
  recorded; the others are unaffected. Observations are kept as evidence.
- The scheduler reserves capacity for current risk alerts, so a backlog of
  background reads cannot delay them.
- Missed expected work becomes a monitoring interruption for every subscribed
  portfolio. A zero AI balance or a blocked assistant never suppresses it or a
  deterministic alert, and community activity alone never starts a paid run.
- The account export includes your subscriptions and projections.
