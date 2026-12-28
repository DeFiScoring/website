## Unreleased — Process: each open issue has one label that says who must act (#1728)

- Six labels: `ready`, `blocked: owner`, `blocked: hold`, `blocked: pr`, `blocked: external` and `blocked: licence`. `docs/process/issue-labels.md` says when to use each.
- `scripts/label-audit.mjs` lists open issues with none or more than one of them. It reads only, and an incomplete read is an error, never "no violations".
- The closure register is brought up to date: #740 is closed, and so are five child issues of #713 and #843.
- Three suites now run on every pull request: `closure-register`, `purpose-gate` and `process-docs`.
