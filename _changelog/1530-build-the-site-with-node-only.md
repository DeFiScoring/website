## Unreleased — The site is built with Node only; Jekyll and Ruby are gone (#1530)

- The Worker's copy of the site now comes from `scripts/build-site.mjs`, as the
  Cloudflare Pages copy already did (#79). The pages themselves do not change.
- `Gemfile`, `.ruby-version` and two unused configuration files are removed. No
  CI job installs Ruby any more.
