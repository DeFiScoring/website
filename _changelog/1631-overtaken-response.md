## Unreleased — A slow ingestion run cannot undo a correction (#1631, #162)

- If two ingestion runs overlapped, the slower one could write an older price or
  supply over a correction the faster one had already stored.
- A response now replaces only a value that was stored before the response was
  asked for. Otherwise nothing is written and the page is read again.
- Ingestion is off and no source is registered, so no stored data is affected.
