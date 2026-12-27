## Unreleased — The working rules are on `main`, and large files are refused (#1727)

- `CLAUDE.md` holds the rules for one change, `docs/process/coordination.md` how sessions share the work, `docs/STATUS.md` the current holds and merge order, and `docs/README.md` an index of the documents. What the owner has not decided is marked "not decided".
- `scripts/file-size-check.mjs` fails a change that adds a file over 300 KB, unless `scripts/file-size-allowlist.json` lists it with a reason. CI does not run it yet: the integrator adds the step.
- `CLAUDE.md` is not published on the site.
