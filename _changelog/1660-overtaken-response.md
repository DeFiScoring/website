## Unreleased — A slow ingestion run cannot undo a correction (#1660, #162)

- If two ingestion runs overlapped, the slower one could write an older price or
  supply over a correction the faster one had already stored.
- A response now replaces only a value that was stored before the response was
  asked for. Otherwise nothing is written, the run reports `overtaken`, and the
  page is read again. This also holds if the database was restored in between.
- A later answer from a run that started earlier is now read as the newer one.
- The cost record counts the extra read, also when the source does not answer.
- Ingestion is off and no source is registered, so no stored data is affected.
