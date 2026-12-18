<!--
Draft of .github/pull_request_template.md (#237). Session 03 copies it into
.github/ (requested on #200). Edit this copy; keep the two identical.
-->

## What changes

<!-- One or two sentences. Link the issue: "Closes #NNN" or "Part of #NNN". -->

## How it was tested

<!-- Suites run, with their pass counts. Name any fixture values you set, and say they are not decisions. -->

## Identity hygiene (#237)

- [ ] People are named by role only ("the designated owner", "the infrastructure operator"), never by name.
- [ ] No real person's email address, wallet address, credential, key, identity reference or internal hostname appears
      in the code, fixtures, docs, commit messages or this description.
- [ ] Synthetic values only: reserved domains, repeated-byte addresses, keys made in the test, `test-` references.
- [ ] `node scripts/identity-hygiene-check.mjs --base origin/main` passes.
- [ ] Owner decisions that are still open are left unset, so the code fails closed. None is guessed.
- [ ] Security-sensitive findings went to private vulnerability reporting, not into this PR.
