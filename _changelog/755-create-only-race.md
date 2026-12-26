## Unreleased — Evidence store: check the bytes when a create-only write is refused (#755)

- If another writer takes a content key between the store's check and its write,
  the store now hashes the bytes that are there. Different bytes give
  `write_failed: object_mismatch`: no manifest row, and nothing is published.
- Before, the refused write was recorded as stored. A later read reported the
  object as tampered, but the value had already gone out.
- The evidence bucket is not configured in production, so no stored data is
  affected.
- Recovery after a D1 restore: the control record now keeps a journal of every
  evidence write and expiry, with its recovery generation. D1 cannot hold it,
  because the restore would rewind it.
- Before, the generation was dropped by the real D1 manifest, so a stale
  writer's row could not be told from an unexplained one. An object stored and
  expired after the restore point could be written again.
- The control record exists as a Durable Object class that nothing binds. The
  drill passes twice on local D1, R2, KV and Durable Objects. No remote restore
  was run.
- Publishing a rank snapshot now passes the same fence. Without a known, open
  control record the publication gate refuses and writes nothing. Nothing is
  bound in production, and nothing publishes there today.
- If a restore undoes a published correction, the check after the restore names
  it, and reopening needs an approval that states how many were undone.
- The second, unused fence library is removed.
