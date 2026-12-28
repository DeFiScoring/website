# Developer sandbox and scoped keys (#798): check of 27 December 2026

`main` at `79c4a56f6`, which has the customer limit (#1778), plus the change that adds this file. Synthetic data and local browsers only.

| Criterion | What was run | Expected | Seen |
|---|---|---|---|
| 1. A new developer reaches a fixture call and evidence; missing and stale values | `test/dev-keys.mjs`; the browser walk | 68.25, then its evidence; `insufficient` and `stale` shown as reasons | As expected |
| 2. Revocation and quota on every endpoint; a lost counter refuses | A separate probe: 3 operations with 9 key states each (none, unknown, revoked, expired, membership lost, rotated out, over the limit, counter down, counter without a number) | 401, 429 or 503; no value, no key and no invented usage in the answer | 132 of 132 checks |
| 2. No real credential in history, diagnostics or examples | The browser walk reads the address, the console and the page after a full session | Nothing | Nothing |
| 3. Widths, cancelled creation, rotation overlap, lost permission; production needs approval | The browser walk at 320, 390 and 1,440 px; `test/dev-keys.mjs` | Cancel leaves no key; the old key ends with the overlap | As expected |
| 4. Frames, denied path, keyboard, reflow and recovery | The walk creates and cancels by keyboard; axe; the `DevDesk` and `D10` frames | No sideways scroll, no axe finding | As expected, on the local page and on a site build under the site's response policy |

**One correction to the probe:** its first run sent an empty stress request, which is refused as invalid (422) before it is counted. With a valid body it gets 429 and 503.

## Not run

- A phone, a screen reader, or a person new to the API.
- The page on a real deployment. `developer_sandbox` is off, and turning it on is the owner's decision.
- Keys in a database. They live in memory until the tables are allowed (#797, #800).
