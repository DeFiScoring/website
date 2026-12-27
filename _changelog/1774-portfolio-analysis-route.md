## Unreleased — The portfolio analysis page has its data route (#1774, #230, #231, #224)

- `GET /api/v1/portfolios/{id}/analysis` answers what `/research/portfolio/` asks for: the priced subtotal, positions, concentration and what is left out, from the latest stored run. The page called this path before, and nothing served it.
- It prices nothing and runs nothing. A portfolio with holdings and no stored run gets a refusal that names what is missing, not an empty portfolio. A scenario appears only if the member ran it before.
- It says when the holdings changed after the run.
- The route is off with the other portfolio risk routes (`PORTFOLIO_RISK_API_ENABLED`). Nothing writes runs in production yet.
