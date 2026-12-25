## Unreleased — Release gates refuse evidence that proves less than it seems (#1645, #246)

- **Fixed:** the release gate check no longer passes on evidence dated in the future, a ranking with rows missing, a missing list of admin changes, or a failing workflow run beside a passing one.
- **Added:** a release candidate's report names the outage conditions and pages that nobody tried.
- The report is still advisory: nothing in CI or deploy reads it.
