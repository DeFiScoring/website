## Unreleased — No automation writes remote D1; later tables seeded; four crons (#82)

- `test/toolchain.mjs`: no workflow step, no package script other than the
  owner-run `migrate:remote`, and no script under `scripts/`, `test/` or
  `tools/` writes remote D1 (`d1 migrations apply`/`d1 execute` without
  `--local`, D1 `--remote`, running `migrate:remote`, D1 HTTP write
  endpoints); `deploy.yml` contains no migration command; no `pre`/`post`
  lifecycle hook. Negative fixtures name the refused step.
- `test/migrations-order.mjs`: a migration that alters, drops, guards
  (trigger, unique index) or rewrites an existing table with no seeded rows
  now fails, named. New seeds: model registry rows in `populated-0021.sql`
  (before 0025's trigger changes) and a `populated-0027.sql` stage with
  observation and cap/fdv rows (before 0042's derived-row guards). 55 tables
  no later migration touches are still listed as not compared.
- `docs/architecture/data-plane.{json,md}`: "Three crons" now reads four
  (`17 3`, `*/5`, `*/15`, `*/30`); `test/data-plane.mjs` pins the count and
  cadences against `wrangler.jsonc`.
