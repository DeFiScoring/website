## Unreleased — Look-through, concentration and scenario routes (#231, #230, #519)

- New signed-in routes read a portfolio's look-through and concentration, and run and store what-if scenarios. The list of scenario templates is public. All are off until `PORTFOLIO_RISK_API_ENABLED` is `"true"`.
- Migration 0066 stores look-through runs and scenario runs. Account export and deletion include them.
- Figures come only from stored runs. With no run the answer is "unavailable" and a scenario is refused, with no number.
- Repeating a request returns the stored result and counts once against the daily limit.
- A stored run now keeps its currency and the relationships it used. Reads at a run's exact time find it in any time format.
- A stress lab page at `/dashboard/stress-lab/` uses these routes. It shows the horizon, every assumption with its source, a range for each figure, and what is not modelled. It is built only when `stress_lab` is on, and it is off.
- Saved scenario runs are kept for one year. The daily clean-up that deletes older ones is off until `SCENARIO_RUN_PRUNE_ENABLED` is `"true"`.
