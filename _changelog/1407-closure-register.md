## Unreleased — Closure register, owner packets and the vault-share news fix (#1407)

- News about an asset held through a vault now reaches a loan that depends on it (#855). Before, that loan was left out while coverage still read complete. Links with unreadable dates, or one holding with two values, now lower coverage.
- New closure register for 49 issues and 235 acceptance criteria, in `docs/decisions/closure-register.md`. Check it with `node scripts/closure-register.mjs`.
- New owner cards for commercial packaging and external review, a three-team pilot framework (#830, #831), and an index of the seven owner decisions. None is decided by this change.
- Each of the 15 launch rows is checked against `main`. Four still cite work that is not there: ChatGPT, Claude, local MCP and the offline file.
- The usage and cost board shows queue growth (#740).
- The claims lint no longer reads `_changelog/`, which is not published. 16 matches on pages and scripts are registered after review (CR-080 to CR-095). No page wording changed (#540).
