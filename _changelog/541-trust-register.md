## Unreleased — Security and trust register, outside-service disclosure gate, and error-text hardening (#541)

No page is published yet. That needs the owner's attestation and a recorded
security review of the text.

- `_data/trust_register.json` holds the trust page's statements, the
  confirmation rows behind each one, and the processor list.
  `scripts/trust-register.mjs` checks it, and `test/trust-register.mjs` runs
  the check (50 checks).
  - The build check fails when a processor has no purpose, a statement has no
    confirmation row, an owner attestation is past its review date, or a
    footer link is empty (the four #541 fixtures).
  - It also fails on certification, audit, uptime, compliance, encryption or
    isolation wording, and on internal names.
- **Every outbound call in the Worker** (39 call sites) and **every external
  origin in the browser's Content-Security-Policy** (12) must map to a listed
  processor. Every literal host in `worker/` must be a processor host or a
  listed link. Adding a new third party without listing it fails the test.
- Re-deriving the list from the code found services that S15's draft did not
  list: Telegram (alerts), GitHub (the in-app issue form, whose reports are
  public), and the static CDNs. The check also confirms The Graph is not
  called.
- privacy.md section 5 differs from the processor list. The differences are
  recorded in a list that can only shrink. privacy.md itself is unchanged,
  because it is legal text (#544).
- `docs/trust/confirmation-record.md` is generated from the register. The
  test fails if it is out of date.

Security fixes found while listing outside services:

- **Billing checkout and portal** (`worker/handlers/billing.js`): when Stripe
  refuses a request, the signed-in caller gets only `stripe_checkout_failed`
  or `stripe_portal_failed`.
  - Before, the response carried Stripe's own message. That message can name
    customer and price identifiers, and for a rejected key it quotes the key
    in masked form.
  - The log line now records only Stripe's status, type and code, so the
    message is kept out of the logs too.
- **`test/error-exposure.mjs`** (18 checks) lists every place in `worker/`
  that puts exception text into a response (CWE-209), with who can receive it.
  - A new place fails. A fixed place must be removed from the list, so the
    list only shrinks.
  - 12 public places remain, all in `worker/index.js`, including the top-level
    catch that S12 recorded (#944). Their fixes are requested from S03.
- **In-app issue reports:** `worker/lib/report-issue.js` builds the GitHub
  issue payload. Only the title and body come from the reporter:
  - labels come from a fixed list;
  - the page, wallet and user-agent fields cannot inject markdown, and the
    wallet is marked as not verified;
  - mentions are defused;
  - GitHub's response text is not returned to the caller.

  `test/report-issue.mjs` has 30 checks, plus 5 router checks that print GAP
  until S03 applies `docs/handoffs/2026-12-17/S17-report-issue-wiring.patch`
  to `worker/index.js`. With the patch applied, all 35 pass.
