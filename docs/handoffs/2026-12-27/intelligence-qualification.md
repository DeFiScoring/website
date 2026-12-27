# Handoff: independent qualification of the intelligence foundation, 27 December 2026

Lane `intelligence`, review only. `main` at `79c4a56f6`.

1. **Done:** 29 issues checked (#1070 to #1074, #1076 to #1098, #1166). The record is
   [2026-12-27-int-independent-qualification.md](../../verification/2026-12-27-int-independent-qualification.md).
   No issue was closed and no product code changed.
2. **Open branch:** `claude/int-qualification-20261227`. It holds the record, one
   deferred suite, its manifest line and a release note.
3. **Tests:** 41 suites of the intelligence scope and the process checks pass.
   A full `npm test` passed 644 of 646 suites: `revoked-reads` and
   `risk-pro-prototype` fail on this commit and are not part of this work.
4. **Second round:** the fixes in #1843 were tested at `dc87c777`, and the last
   commit of it at `b413c3c7`. F2, F4 and F9 are fixed there, F1 except for failure
   capture. Nine low defects, S1 to S9, are in the record. **Next:** S1 and S2.
5. **For the integrator:** a runner line for `intel-random-histories`.
6. **For the owner:** whether a separate session counts as independent review
   (D1 in `docs/intel/owner-readiness.md`). Security findings were sent privately.
