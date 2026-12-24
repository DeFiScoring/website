## Unreleased — Public asset and ranking reads cost far fewer database rows (#157, #114)

- One asset read 2,192 database rows and now reads 17. Each public request
  asked the database's own schema list whether its tables exist, and that list
  is scanned in full every time. The check now names the table instead.
- `node scripts/measure-read-api.mjs` measures bytes, statements and rows read
  for each public route with 25 and 100 synthetic assets.
