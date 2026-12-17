## Unreleased — Security and trust page: statements are checked against the code, and every outside service the site calls is listed (#541)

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
