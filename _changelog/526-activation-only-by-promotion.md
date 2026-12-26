## Unreleased — After the governance cutover, a model goes live only through promotion (#526, #185)

- Once the owner records the governance cutover, a rated model can become active only through the promotion step. That step holds the review rules and writes a public changelog entry. The cutover is not recorded yet, so nothing changes today.
- The review queue accepts model monitoring breaches, one open item per indicator and version. A breach never changes a rating.
- Monitoring can run straight after a publication. If it fails, the published snapshot stands and the failure is reported.

Two ways around the rule are closed. Neither can have been used: no cutover is
recorded.

- A new family registered as outside the gate could go straight from draft to
  active. Only the existing legacy models still can.
- A version registered after the cutover could carry an earlier date and so skip
  the review and the validation. It is refused.
