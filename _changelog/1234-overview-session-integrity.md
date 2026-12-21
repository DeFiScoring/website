## Unreleased — Dashboard authorization refusals and override regression (#1234, #1043, #525)

- Distinguish dashboard authorization refusals from score-source outages, suppress previously rendered figures after session expiry, and prevent an unauthorized portfolio read from falling back to a browser snapshot (#1043).
- Exercise critical-condition override composition across permutations without changing historical snapshot serialization (#525).
