# Handoff: infrastructure, recovery fence, 27 December 2026

`main` at `d52d3321a`. One step of #755.

- **Done:** #1813 (draft). `quiesce()` changes the control record in one step, so lease
  traffic cannot starve it. `test/workerd-recovery-fence.mjs` no longer fails at random.
- **Open:** branch `claude/adoring-bardeen-6rvulf` holds #1813. Next: the owner's word to merge.
- **Tests:** `workerd-recovery-fence` 75/75, repeated 12 times. Full `npm test` before the
  release note was renamed: 643 of 644. `changelog` failed on the note's name and passes now.
- **Waiting for the owner:** the merge of #1813.
- **For the next session:** `close()` still uses read and compare-and-set. On a busy record it
  can answer `contended` and leave the record open. #1707 merges with #1813 without a conflict.
