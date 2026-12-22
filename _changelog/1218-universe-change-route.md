## Unreleased — Universe change route with an audited write (#1218, #241)

Migration `0063_universe_source_uses.sql`, additive. The route is not wired
into `worker/index.js` yet, and no flag changes.

- A data steward can include, exclude or unrank a catalogued subject, and
  switch a source on or off for one use, through an admin API. Each accepted
  change is written in one batch with its audit record. If someone else
  changed the same thing first, nothing is written, not even the audit record.
- Analysts and auditors can preview a change and cannot make one.
- No source can be switched on until a licence basis and an activation
  decision are recorded for it. Neither has a store yet, so today every
  request to switch a source on is refused.
- The console stays read-only. This adds no control to it.
