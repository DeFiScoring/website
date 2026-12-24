# Owner identity record and public hygiene (#237)

This repository is public. Its issues, pull requests, commits, CI logs, fixtures and configuration can be read by anyone, so they are the wrong place for anything that identifies a person. This page describes process only. It does not claim legal compliance.

## Where identity records are not kept

None of the following ever holds a name, email address, wallet address of a real person, identity document reference, credential or internal hostname:
- this repository: code, docs, fixtures, configuration, issue and PR templates;
- its issues, pull requests, reviews and discussions;
- commit messages and branch names;
- GitHub Actions logs and artifacts;
- the Worker's public configuration (`wrangler.jsonc`), D1 or KV, except for the opaque reference described below.

The owner is called **"the designated owner"** in all public text. Other role holders are named by role (infrastructure operator, auditor, model publisher), never by person.

## The private owner identity record

| | |
|---|---|
| Kept by | the designated owner, in a private store the owner controls, outside this repository and its CI |
| Read by | the designated owner, and the verifier during a verification or recovery (#238, #243) |
| Referenced from the platform as | an opaque reference only (for example `idrec:<random>`). It contains no personal data and cannot be resolved without access to the private store. |

Fields, defined here and filled in only privately:

| Field | Meaning |
|---|---|
| `record_ref` | the opaque reference the platform stores |
| `verified_identity_ref` | reference to the verified legal identity evidence, kept in the private store |
| `verification_method` | method class, e.g. in-person, document check, independent signer (#238) |
| `verified_at` | date of verification |
| `verifier_role` | the role that performed it (a role, never a name, in anything public) |
| `principal_ref` | the platform principal id (SIWE user id) the record is linked to |
| `recovery_contacts_ref` | reference to recovery contacts, kept in the private store |
| `review_due` | the next review date |
| `status` | absent · unverified · verified · review overdue · superseded · recovery in progress |

Its existence is confirmed publicly by one dated, content-free attestation on #237, such as "record created and reviewed on <date>", and nothing more.

## Hygiene rule

In issues, PRs, commits, fixtures, docs and logs:

1. Say "the designated owner", or the role, never a person's name.
2. Never include a real person's email address, wallet address, credential, key or internal hostname.
3. Use synthetic values: reserved domains (`example.com`, `example.org`, `example.net`, `.example`, `.test`, `.invalid`, `.localhost`) and repeated-byte addresses such as `0x1111…1111`. Tests build keys and addresses at runtime from fixed seeds.
4. A well-known public contract address (a token or protocol contract, not a person) may appear when the line carries the marker `identity-hygiene: public-contract`, so a reviewer sees the claim.
5. If a value already in the tree may identify a person, do not discuss it in public. Tell the designated owner privately; the owner decides whether to keep, replace or rotate it.

## The check

`scripts/identity-hygiene-check.mjs` scans the lines a change adds (`git diff <base>...HEAD`) and fails when one of them introduces:
- an email address outside the reserved domains;
- an EVM address that is not a repeated-byte synthetic value and has no public-contract marker;
- an internal hostname (`.internal`, `.corp`, `.intranet`, `.lan`).

It uses pattern matching only (#101). Its report gives file, line and kind and never prints the matched value, so a CI log does not repeat what was caught. It never lists lines already in the tree. `scripts/identity-hygiene-allowlist.json` holds documented exceptions; every entry needs a kind and a reason. The shipped list is empty.

```bash
node scripts/identity-hygiene-check.mjs --base origin/main
```

Tests: `node test/identity-hygiene.mjs`. The negative fixture is generated at runtime, so no flagged value is committed. The suite also runs the check on this checkout:
- the owner and identity process files (`GOVERNED` in the test) are scanned in full, always;
- when `IDENTITY_HYGIENE_BASE` names a base ref, the lines added since it are scanned too. Without it, the suite prints that the diff scan did not run.

Known limits:
- Names cannot be detected by patterns; rule 1 is process.
- Non-EVM address formats are not matched.
- A value split across lines is not matched.

## Security-sensitive findings

Report suspected vulnerabilities through GitHub private vulnerability reporting (see `SECURITY.md`). A public issue carries only the non-sensitive acceptance criteria, never the finding.

## Templates

The rule is in `docs/CONTRIBUTING.md`. The PR template and the issue-template config in `.github/` carry it too. Their reviewed copies are in `docs/process/`, and `test/identity-hygiene.mjs` fails when a pair differs.

## Not done here

- Running the check in required CI: a `tests.yml` step that sets `IDENTITY_HYGIENE_BASE` or calls the script with `--base`. Requested on #200.
- Creating the private record and posting its attestation. Only the designated owner can do this.
