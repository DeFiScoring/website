## Unreleased — the validation runner reads each archive entry once per ranking (#1698, #571, #251)

The coverage run on `main` stopped `validation-runner-bridge` at its 120 s limit. One ranking sent about 759,000 reads of 6,400 entries through the look-ahead guard and parsed their times on every read.

- `scripts/validation/as-of-view.mjs`: each time text is parsed once. A changed entry is still checked again, and an unreadable time is still refused.
- `validation/lib/runner-bridge.js`: each entry is guarded on its first read within a ranking.
- Reports, rankings and the entries they read are identical. The suite takes 5.5 s instead of 29 s; its limit and checks are unchanged.
