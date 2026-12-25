# Contributing

This file lives in `docs/` so the site build never publishes it; GitHub still shows it as the contributing guide.

This repository is public. Anyone can read its issues, pull requests, commits, CI logs, fixtures and configuration.

## Identity hygiene (#237)

The full policy is in [`docs/identity-hygiene.md`](identity-hygiene.md). In short, in issues, pull requests,
commit messages, branch names, code, fixtures, docs and logs:

1. Write **"the designated owner"**, or the role (infrastructure operator, auditor, model publisher), never a person's
   name.
2. Never include a real person's email address, wallet address, credential, key, identity document reference or
   internal hostname.
3. Use synthetic values:
   - reserved domains: `example.com`, `example.org`, `example.net`, `.example`, `.test`, `.invalid`, `.localhost`;
   - repeated-byte addresses such as `0x1111…1111`;
   - keys generated in the test from fixed seeds;
   - record references that start with `test-`.
4. A well-known public contract address (a token or protocol contract, not a person) may appear only with the marker
   `identity-hygiene: public-contract` on the same line.
5. Owner decisions that are still open stay open in code. They are values the owner has not yet set, such as the
   step-up freshness window, the recovery waiting period and the identity option. Never commit a guessed default for
   one: leave it unset, so the code fails closed.

The private owner identity record lives outside this repository and its CI. Only the designated owner keeps it.

## Security findings stay private

Report a suspected vulnerability, or any finding about how access control behaves today, through GitHub private
vulnerability reporting (see [`SECURITY.md`](../SECURITY.md)). The public issue carries only the non-sensitive
acceptance. If a value already in the tree may identify a person, do not discuss it in public. Tell the designated
owner privately.

## The check

The hygiene check uses pattern matching only. It scans the lines your change adds and never prints a matched value:

```bash
node scripts/identity-hygiene-check.mjs --base origin/main
```

It also runs inside the test suite, `test/identity-hygiene.mjs`:
- The owner and identity process files are always scanned in full.
- When `IDENTITY_HYGIENE_BASE` names a base ref, the lines added since that base are scanned too. No CI job
  sets it yet, so run it yourself before you open a pull request:
  `IDENTITY_HYGIENE_BASE=$(git merge-base HEAD origin/main) node --no-warnings --import ./test/lib/net-guard.mjs test/identity-hygiene.mjs`.

A finding names the file, line and kind. Replace the value with a synthetic one, or ask the designated owner to review
it privately. Any allowlist entry in `scripts/identity-hygiene-allowlist.json` needs a kind and a reason.

## Pull requests

Use the checklist in [`docs/process/pull-request-template.md`](process/pull-request-template.md).
