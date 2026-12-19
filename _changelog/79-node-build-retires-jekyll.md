## Unreleased — Node build ready to replace Jekyll everywhere; SIWE bound to the page's host (#79, #80)

- `scripts/build-site.mjs`: `--target worker` builds the Worker's `_site/`
  without the Pages `_worker.js`; `--config a,b` / `SITE_CONFIG` overlays
  configs like Jekyll's `--config`, so the research flag-on rehearsal needs no
  Ruby; the output directory is checked before it is emptied (the filesystem
  root, home, the repository and any other in-repo directory are refused).
- Facts, claims and RWA-provenance checks also run on the generated HTML.
- Browser, a11y and workerd suites serve the Node build by default
  (`SITE_DIR` still overrides).
- SIWE sign-in and wallet link: a message signed for one allowlisted host is
  refused when presented from another (`401 domain_mismatch`), tested through
  the Pages router.
- `test/preview-isolation.mjs`: every Worker binding type has a preview
  counterpart or is a recorded owner gap; a new binding type fails the suite.
- `pages-outcome` and `ci-baseline` treat the Jekyll `parity` job as optional.
- The Jekyll removal itself is the patch
  `docs/handoffs/2026-12-15/S02R-jekyll-retirement.patch`, applied by S03 after
  the S02-S03 integration patch and `S02R-pages-promote.patch`; plan and
  apply order in `docs/pages-migration.md`.
