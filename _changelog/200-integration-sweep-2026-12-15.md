## Unreleased — Integration sweep: S02 release patch, account export, every test classified (#200)

Session 03 applied the shared-file requests recorded on #200 for work already on main.

- The rebuilt S02 workflow patch (#671): settle checks and schedule watch
  after a deploy, Pages consent and superseded handling, Tests result and
  Pages result jobs, and reserved paths answering 404 before the assets
  binding (#548, #555, #569, #573, #582, #78).
- Account export includes personal-feature data (#255).
- `worker/index.js` may not grow in lines or top-level functions (#532).
- 37 more suites run in `npm test`, plus two browser steps (#535, #537).
  Every `test/` script is classified in `test/manifest.json`, and an
  unclassified one now fails the suite (#556).
