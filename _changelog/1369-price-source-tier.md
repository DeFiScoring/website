## Unreleased — Every fallback price names the provider it came from (#1369)

- Each entry of a price map now carries `source`: `coingecko` or `defillama`. A map filled from both providers used to lose that. A source sent by the provider itself is overwritten.
- Cached price maps from before this change are not read (key prefix `px:v4:`). They expire after 60 seconds anyway.
- The last two allowances in `test/known-failures.json` are retired. No known failure is registered now.
- No price, score or API field changes.
