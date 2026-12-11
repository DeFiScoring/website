# Read-only sources and coverage view (#241)

This covers the read side of #241 section 2 (coverage gaps) and section 3 (sources). It is built on #430's source monitor; nothing in #430 is replaced.

Files:
- `assets/js/admin-sources-view.js`: pure renderers. They make no requests and import nothing.

Tests: `test/admin-sources-view.mjs`.

## Inputs
- **Sources.** `renderSources(rows, { monitorLastRunAt, contract })` takes the rows from #430 `aggregate()` (`worker/lib/source-monitor.js`, contract version 2). The test builds them with the real `aggregate()`.
- **Coverage.** `renderCoverage(body, { httpStatus })` takes the #397 `GET /api/v1/coverage` envelope or error body. The test bodies follow #397's handler mapping, because #397 is stacked on another branch.

## Rules (asserted)
- **Four questions, four cells.** Every row has four separate cells, never one colour: upstream state, data freshness, terms (licence), and incident.
- **Rate limits.** A sustained rate limit reads "Our rate budget" and opens an incident labelled that way. It never reads "Failing".
- **Stale monitor.** If the monitor has not run recently, every configured source reads Unknown, never OK.
- **Stale data.** Stale data from a healthy source is shown in the data cell. It is not an outage and opens no incident.
- **Unknown terms.** An unknown licence reads "Terms unknown" and is not styled as OK. The upstream state is unaffected.
- **Reasons.** Reasons are shown by code from an allowlist. Only numbers and known probe-error codes are kept.
  - Upstream values are never echoed: the `got` value of a wrong answer, drift field names, and unknown codes. Unknown codes read "Other".
- **Coverage values.** Coverage that is not available or has no ratio reads "Not available", never 0%. A real 0 under a stale reference reads 0.00% and is labelled "Stale reference".
- **Coverage read failures.** A failed read says "Coverage cannot be read. This is not zero coverage." It echoes no server text. A 404 reads "No published snapshot".
- **Coverage references.** A reference without a licence reads "Terms unknown".
- **Escaping and controls.** All text is escaped. No control is rendered. Secret-shaped and URL fields are dropped. This is defence in depth: the renderers never print unlisted fields.

## Mutations (each makes the suite fail)

| Mutation | Failing checks |
|---|---|
| Rate limit shown as Failing | 1 |
| Unknown state shown as OK | 1 |
| Unknown licence styled OK | 1 |
| Upstream value echoed | 1 |
| Unknown reason echoed | 1 |
| Not-available shown as a number | 1 |
| Null ratio shown as 0% | 1 |
| Server error message echoed | 1 |
| OK opens an incident | 2 |

Removing `redact` fails no check (see above).

## Not in this slice
- **Read routes.** #430 does not persist yet; `source_probe_results` needs a #200 slot. The admin health section is Session 07's. Until both land there is no route for a page to call, so there is no page script and no `admin/index.html` change.
- **Universe configuration and licence editing.** These are #241 sections 1 and 3 write side. Any mutation goes through the audited, step-up-gated admin actions (#357, #340) once their owners schedule them.

## Run
```bash
node test/admin-sources-view.mjs
```
