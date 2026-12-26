## Unreleased — Release gates refuse evidence that proves less than it seems (#1645, #246)

- **Fixed:** the release gate check no longer passes on evidence dated in the future, a ranking with rows missing, a missing list of admin changes, or a failing workflow run beside a passing one. A candidate is also refused when its evaluation time cannot be read, or when a waiver has expired since its evidence was written.
- **Added:** a release candidate's report names the outage conditions and pages that nobody tried. The outage test's results now reach that report, and every condition and page is tried.
- The report is still advisory: nothing in CI or deploy reads it.
