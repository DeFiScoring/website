## Unreleased — Claims register passes again (#540)

- The claims lint no longer reads `_changelog/`. Those notes are not on the site: Jekyll skips the folder and `scripts/verify-pages.mjs` requires it to answer 404.
- 13 matches added to pages and scripts since the last review are registered (CR-080 to CR-092). Each was read in place. None is a claim about the service: filter labels, a code comment, model-card inputs, one API sentence and two prototype boards.
- No page wording changed. The claims policy is still a proposal and needs the owner's approval, and 28 entries still wait for an owner decision; the first expires on 2027-03-31.
