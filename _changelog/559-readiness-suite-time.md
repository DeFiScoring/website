## Unreleased — The schema readiness suite no longer runs out of time (#559)

- `test/schema-readiness.mjs` finds which earlier migrations each migration needs. It now leaves them out in blocks instead of one at a time. The result is the same; the suite takes about 13 s instead of 64 s.
- In CI it was over its 60 s budget and could reach its 120 s limit. Every new migration made it slower.
