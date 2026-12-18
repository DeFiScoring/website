## Unreleased — Serve the Pro report capabilities route (#774)

`/api/v2/reports*` is now routed in the Worker. Only one route answers with data: `GET /api/v2/reports/capabilities`. It needs a session and returns the server's decision for the caller's own subscription: what the account may create, save and export, and why not where it may not. Every other route keeps answering `404 feature_disabled` while `PRO_REPORT_FLAGS` is unset, which is today's setting.

- With the flags off, these routes now read no report tables, so nothing new is touched before the report storage migration lands.
- Cross-site POSTs are refused by the existing origin check before the handler runs.
