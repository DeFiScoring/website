## Unreleased — Evidence store: check the bytes when a create-only write is refused (#755)

- If another writer takes a content key between the store's check and its write,
  the store now hashes the bytes that are there. Different bytes give
  `write_failed: object_mismatch`: no manifest row, and nothing is published.
- Before, the refused write was recorded as stored. A later read reported the
  object as tampered, but the value had already gone out.
- The evidence bucket is not configured in production, so no stored data is
  affected.
