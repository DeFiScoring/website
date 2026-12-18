## Unreleased — Flow explorer and news evidence on fixtures (#852)

Covers #849–#861. Behind `pro_shell`, which stays off. Everything runs on
simulated data: there is no feed, no remote browsing, no inference and no billing.

- New flow explorer at `/dashboard/flows/` (#852). It filters by wallet, date
  and asset, and the filters are kept in the URL. A swap shows as one row,
  with its pool legs as detail. A one-wallet view explains why a transfer
  changes class there; the book's membership does not change. An evidence
  drawer shows the receipts behind each row. You can compare with a
  superseded revision, and add the flows to a local report.
- Flow reconciliation quarantines incomplete movement records instead of
  dropping one as a duplicate. It also matches checksummed member addresses
  (#849).
- The joint shock now shocks debt as well, and lists positions it cannot
  value as exclusions instead of failing (#851).
- New news and governance evidence modules (#853–#855):
  - each source is admitted for specific uses, and removing a source keeps
    its items out of later exports, recaps and model contexts;
  - copied reports count once, and observations taken over different windows
    or from different source families are never averaged;
  - claims are mapped to holdings, with each holding counted once, and a rumor
    never changes a health factor.

  The **News impact** tab on Dossiers shows this, including a no-news state.
