## Unreleased — Node track: environment RPC overrides mapped to the provider registry (#212, #206, #215)

No route, binding, migration, secret or flag changes. The sign-in path and
every other caller still read the environment variables directly.

- The environment RPC overrides (`RPC_URL_<chainId>`, `ETH_RPC_URL`, and the
  older `ARB_RPC_URL` and `POLY_RPC_URL`) can be described as provider
  registry rows (#212). The rows name the variable, never its value. They
  start registered, with no traffic, so nothing routes through them until
  they are verified and enrolled.
- A smart-contract wallet sign-in check gives the same answer through the old
  path and through the new HTTPS adapter, on fixtures.
- The fixture-chain guide's example is now run by the tests (#206). The
  bring-your-own-node acceptance suite also runs the production health and
  routing modules (#215).
