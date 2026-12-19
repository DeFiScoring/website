# 5. Private security-review handoff (public-safe)

**This file is deliberately content-free.** The repository is public. It names *where* private work happens and *what must be recorded*, never a finding, reproduction step, alert content, credential, hostname, account identifier or person. Anything sensitive goes only into the private channels in 5.1.

**Issues:** #127 (private security triage, public placeholder), #469 (security and quality workflow), #237 (private owner identity record), #543 §2 (external review option), #238 / #242 / #243 (identity, step-up, bootstrap).

## 5.1 Private channels to use

| Channel | Use for | Where |
|---|---|---|
| GitHub private vulnerability reporting / draft security advisory | Each security finding, including the #127 suspension-enforcement review | Security → Advisories (linked from `SECURITY.md`) |
| Owner's private store (outside the repository and CI) | Identity record, recovery contacts, vendor contracts, legal advice | `docs/identity-hygiene.md` |
| Cloudflare and GitHub secret stores | Any credential | never in issues, commits or logs |

## 5.2 What this session could and could not see

| Item | Result |
|---|---|
| Repository security advisories visible to this session | 0 (`GET /security-advisories` returned an empty list). Drafts may be visible only to administrators, so this **does not** show that none exists |
| Dependabot, code-scanning and secret-scanning alerts | not readable (403 for this session's token) |
| Code scanning on `main` `cabd152` | the four CodeQL "Analyze" jobs completed with success; open PR #700 has a failing CodeQL check (content not copied here) |

## 5.3 Owner checklist (#127 acceptance, restated)

- [ ] **S1.** Confirm a private advisory (or equivalent) exists for the suspension-enforcement review. Reference it on #127 **by existence only** ("private item exists, created <date>").
- [ ] **S2.** Scope of that review: sign-in and every privileged action. Outcome recorded privately as "enforced, with evidence" or "gap, with fix".
- [ ] **S3.** Denial fixtures for suspended, revoked and expired cases: added to the public suite no later than the release that contains any fix (fixtures must not reveal the finding before the fix ships).
- [ ] **S4.** Every existing security alert (Dependabot, code scanning, secret scanning) has an owner and disposition, recorded privately. Post on #127 the **count by disposition only** (e.g. "fixed n, accepted n, false positive n, open n").
- [ ] **S5.** Flag any alert that touches financial-calculation dependencies for golden-fixture review (#84, #83).
- [ ] **S6.** Agree a private-handling note: who may see private items; how a new finding is filed; when public disclosure happens. Record that the note exists on #127, not its text.
- [ ] **S7.** Keep #127 open until every private item is fixed or has a dated decision.

## 5.4 External review decision (#543 §2)

| Option | Spend | Revisit trigger (owner sets) |
|---|---|---|
| (a) none for now; rely on #127 and #469 | none | e.g. first paid institutional pilot |
| (b) scoped external review after M1 | yes; #202 row | |
| (c) penetration test before any paid institutional pilot | yes; #202 row | |

- [ ] **S8.** Record the option and revisit trigger on #543. No vendor, price or date in public.

## 5.5 Hand-off note for the reviewer (send privately)

Give the reviewer, through the private channel only:
1. this checklist;
2. the repository paths for authentication, sessions, suspension and admin authorisation (the reviewer can find them; do not list sensitive routes in public);
3. read access to the private advisory;
4. the release commit under review (packet 03: `cabd152` was the last verified release at the snapshot).

## 5.6 Hygiene check for this pack

Before publishing, these files were checked for: credential-shaped strings, account or database identifiers, internal hostnames, personal names and e-mail addresses. Commit SHAs, run ids, public check names and public issue numbers are the only identifiers used.
