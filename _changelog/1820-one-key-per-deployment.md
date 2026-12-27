## Unreleased — One key per deployment, checked against its source (#1820, #149)

- A deployment key, asset standard or id kind named after an object's own machinery (`constructor`, `__proto__`) is refused as malformed. `/api/v1/resolve` answers 400 for such a standard; it answered 503.
- A chain has one native asset. The registry refuses a second one under another coin type. Identifier contract 1.0.1; no key changes.
- The property test compares each key with the deployment it was made from, so two deployments given one key are found.
