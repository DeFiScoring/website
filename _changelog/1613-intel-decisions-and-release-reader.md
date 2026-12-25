## Unreleased — Intelligence engine: reviewers' decisions, release reader, real coverage records (#1613, #1096, #1093, #1079)

Internal engineering-intelligence system only. Nothing is deployed, the deployment hold stays on, and no customer feature changes.

- Reviewers' decisions on admission, identities and usage rights are saved in the durable logs, in all of them or in none. A named, unexpired grant is needed; none exists yet. A reviewer can see why a batch is held, without its content.
- `tools/intel/worker/release.js` serves the signed release channel read-only, with tokens that expire and can be revoked. It is source and tests only: no config and no bucket.
- Fixed: a sync client killed during a sync could be locked out for good, revocations included, when another program later got its process number. Two short moments of a sync had the same effect: while the lock was being written, and between storing a revocation notice and recording it.
- Fixed: the collector did not accept the coverage workflow's records, and read a V8 version as a customer's address. Real records are still held, because 208 test names look like credentials; that is an owner's decision (`docs/intel/collector.md`).
