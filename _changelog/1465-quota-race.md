## Unreleased — Daily limits hold when requests arrive together (#1465, #231)

- Requests sent at the same moment could pass a plan's daily limit. Each one is now counted and refused in a single step. Limits and prices are unchanged.
