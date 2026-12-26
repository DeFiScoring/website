## Unreleased — CI records without check names that look like credentials (#1659, #1083)

- Internal: the test runner withholds a check name, reason or message that looks
  like a credential or customer data before it writes a CI record. The record
  keeps the result and the source line. Ingestion is as strict as before.
- Internal: a coverage run on `main` that has started is no longer cancelled by
  the next merge.
