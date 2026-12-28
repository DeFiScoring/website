## Unreleased — Local developer sandbox for ratings v2 (#1264, #798)

- Run the ratings, evidence and stress adapters on synthetic data in a browser tab. The inspector shows the request and response without including the presented key in either.
- Exercise scoped-key issuance, cancellation, rotation, revocation and quota with the same key library used by the API fixtures.
- The browser walkthrough covers keyboard controls and the 320, 390 and 1,440 px layouts.
- `/developers/sandbox/` runs the proposed `/v2` API on invented data in the visitor's browser. It is built only when `developer_sandbox` is on, and it is off.
- The sandbox now also lists every endpoint with its scope, offers the client to copy, explains sandbox, production and data rights, and shows what changed.
- Usage is shown for three fixture days. A day without a record reads "not recorded", never 0.
