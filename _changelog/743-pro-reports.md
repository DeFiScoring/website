## Unreleased — Personal reports, review boundary and Pro product contracts, behind flags (#743, #774–#782, #809–#820)

Everything here is off by default. `pro_reports` and `pro_shell` are false in
`_config.yml`; the restricted report actions need `PRO_REPORT_FLAGS`, which is
unset. Turning either on is the owner's decision.

- Reports page `/dashboard/reports/` (noindex, hidden from navigation while
  the flag is off): create, save and reopen local drafts, templates, a
  composer with locked disclosures and a privacy review, an exceptions-only
  preview, and matching PDF (print), CSV and JSON exports (#743, #774–#778).
- One capability resolver shared by the page, the plan table and the Worker.
  A lapsed plan still reopens and exports what was authorized locally (#774).
- Frozen, typed report revisions with a content digest, and subtotals that
  reconcile with coverage labels such as "1 of 3 assessed" (#775).
- Worker modules and a proposed schema for client books with consent
  receipts and no self-approval, opt-in signed copies, revocable recipient
  links with corrections, and recurring drafts. The `/api/v2/reports` route
  is not wired yet (#779–#782).
- Contracts and tests for the shell, risk inbox, alert cases, coverage
  ledger, dossiers, multi-asset sections, exposure, scope, plans, admin and
  trust center; a flag-gated bottom navigation, a "Reports by plan" pricing
  section and a `/trust/` page (#809–#820).
- Portfolio → report: with the flag on, the portfolio page offers "Create a
  report from this portfolio". Unpriced holdings stay unvalued, failed chain
  scans are listed as exceptions, and the wallet address is in no id (#743).
- Pricing: the feature grid no longer overflows at 320px.
- Risk inbox `/dashboard/inbox/` and workspace `/dashboard/workspace/`
  (noindex, `pro_shell` only, labelled sample data). The inbox has loan
  stress with hand-off to Reports, alert cases with delivery outcomes and
  corrections, and the coverage ledger. The workspace covers return paths,
  per-permission consent withdrawal, plan entitlements, admin access by role
  with controls off, and recovery states (#810–#812, #816–#820).
- Reports built from a portfolio name one membership revision and one
  observation cutoff. Health factors are per account and never pooled, flows
  show what you gave and received rather than venue legs, and an accepted
  explanation can be removed without changing any figure (#844–#852, #871).
- Loss-event records keep event time, first-seen time and ledger time apart;
  a revision cannot state a time later than when it was recorded, and every
  taxonomy change and reclassification names who made it and why (#507).
  Residual validation for #748, #772 and #801–#808, #824 is recorded in
  `docs/validation/residual/2026-12-16.md`, with patches for the owners.

The open owner decisions for reports, client books and AI commentary are now in
one document, each with its options and a recommendation where there is one.
