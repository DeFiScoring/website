## Unreleased — A suspended model class stays suspended until someone decides (#1637, #185, #186)

- **Fixed:** promoting or rolling back a model version no longer ends a suspension of its class. Only a recorded gate decision does.
- **Fixed:** a new model version needs a real shadow run against the version it replaces, and the number of canary cycles its plan declares, before it can be promoted.
- **Fixed:** a sign-off by the version's own author role, or one dated later than its record, does not count.
