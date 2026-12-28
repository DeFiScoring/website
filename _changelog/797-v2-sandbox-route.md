## Unreleased — The `/v2` ratings API can be tried with invented data (#797, #798)

- The Worker can answer `/v2/ratings`, `/v2/evidence` and `/v2/stress` with
  invented data. It is off until the owner sets `RATINGS_V2_ENABLED`.
- Existing API keys work. Calls count per customer, apart from live API calls.
  Revoked keys and suspended accounts are refused at once.
- Every answer says `X-Environment: sandbox`. No real rating is served.
