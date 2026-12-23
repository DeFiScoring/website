## Unreleased — The evidence store refuses an API key in a URL anywhere in a text (#1352)

- The credential check missed a `/v2/<key>` or `/v3/<key>` URL when the key was
  followed by anything but a slash, for example inside JSON, before a query
  string or in a sentence. Such a response body or envelope could be stored. It
  is now refused, also when the JSON escapes its slashes. An address in the
  same position is still accepted.
- Encoded copies are refused too: `\u0026apikey=`, percent-encoded URLs, HTML
  entities, and secret fields or `user:password@` URLs inside nested JSON. So
  are single-quoted secret fields and an `Authorization` JSON field.
- The dataset recorder redacts the same forms before it writes a capture.
- Found with synthetic data. Production was not checked.
