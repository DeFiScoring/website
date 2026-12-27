## Unreleased — A coverage record cannot be admitted on text, on replaced code or on a late review (#1824, #747)

- The admission resolver for lending and redemption uses (synthetic data only, not used by any page) closes gaps found by an independent review: replaced implementations, configuration changes, withdrawals, unclear records and missing terms no longer admit a use.
- A ledger or redemption with a failed, unnamed or reused receipt no longer reconciles. Contract 1.1.0.
