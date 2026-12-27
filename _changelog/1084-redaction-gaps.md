## Unreleased — Intel redaction finds tokens joined to a name, and stays fast on hostile text (#1084, #1083, #1081, #1082, #1085, #1086)

- Internal only. Nothing is deployed, and no contract version changes.
- **Credentials that got through** are now found: a token joined to a name with `_` (`KEY_<token>`, `<token>_old`, a file name), a quoted password with spaces, and a password in a URL without a user name. A batch that holds one is redacted and stays restricted.
- **E-mail addresses** with letters outside ASCII, with `%40`, or followed by `_` now refuse the batch. So does a public IP address joined to a name.
- **Hostile text** can no longer keep the ingest Worker busy. Some patterns took quadratic time: 8,000 characters could cost 11 seconds. All are linear now, and the suite times them.
- **Dead letters:** the body of a malformed message that holds a credential or customer data is not kept. The record says which detector found it, with the type, the size and the digest. Stored error texts pass the same detectors.
- `scripts/intel-secret-scan.mjs` knows the same token formats as ingestion, and quoted passwords with spaces.
- The ingest Worker's early 404 and 503 answers now have a request id, the usual headers and a log line. An upload that breaks off is refused with 400 instead of raising an error.
- New test: a queue consumer that lost its lease cannot complete, release or dead-letter work that the next consumer holds.
- The docs no longer say that the ingest Worker uses a database, or that findings are stored with the batch.
