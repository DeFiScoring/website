## Unreleased — Ingestion reads its assets from the registry and records its cost (#162)

- A scheduled ingestion run stores rows read, rows written, wall time and raw
  bodies stored in `job_runs.detail`, beside its subrequest count.
- The assets to ask for come from the registry: those included or unranked,
  by the provider's own id. Disputed or double ids are left out and reported.
- New test: when ingestion throws, alert scanning and re-scoring still run and
  do the same work. Ingestion stays off, and no source is registered.
