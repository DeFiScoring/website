# Developer sandbox

Run `npm ci`, then `node scripts/developer-sandbox.mjs`. Open the loopback URL printed in the terminal. The explorer runs the real v2 resolver and scoped-key code against the repository’s synthetic fixtures. The listener serves the interface files. Requests execute in the browser and the per-tab state resets on reload.

Prepare and confirm a fixture key, then choose an approved, unavailable, evidence, stress, stale or denied case. Compare the request with the returned status and body. The fixture records up to six reads per customer per day before returning a quota refusal. All keys share that allowance, a rotated one included. Rotation allows two simulated minutes of overlap, and revocation or lost membership takes effect on the next call.

The UI uses the request, response and key workflows from the [desktop DevDesk frame](../../docs/design/issue-713/pass2/DevDesk.dc.html) and [phone D10 frame](../../docs/design/issue-713/pass4/D10Phone.dc.html). Run `node scripts/developer-sandbox/check.mjs` to exercise keyboard creation and cancellation, the request lifecycle and reflow at 320, 390 and 1,440 CSS pixels. Set `CHROMIUM_PATH` when using a system Chromium.

All keys are generated for the local fixture and live only in memory. The sandbox needs no account, connection, or production credentials. A hosted portal and production access require separate approval.
