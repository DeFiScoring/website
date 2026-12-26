## Unreleased — Closer checks on baselines, dependency profiles and critical conditions (#1628, #251, #521, #525)

- **Added:** the ranking table's CSV and JSON export name a recorded critical condition beside the rating.
- **Fixed:** a critical condition can be recorded only on evidence that is stored under the type the reviewer declares.
- **Fixed:** the volatility baseline gives no rank to an asset whose price feed has stopped, even when the feed still answers.
- No condition is recorded today, and no served score changes.
