# Runbook B: protect `main` with `CI verdict` as the required check

**Who runs it:** the designated owner (repository admin). **Issues:**
DeFiScoring/website#549 (CI02), DeFiScoring/website#78,
DeFiScoring/website#572. Prepared 2026-12-19; **no API call below was made**
except the read-only `GET`s in "State on 2026-12-19".

The policy is `docs/branch-policy.json`: require a pull request, require one
check, `CI verdict`, produced by GitHub Actions (app id `15368`), require
branches to be up to date, no merge queue, block force pushes, restrict
deletions, apply to admins, no bypass. Owner decisions recorded on
DeFiScoring/website#549 (2026-12-16): no merge queue, up to date required,
empty bypass list, force pushes blocked, deletions restricted. The 2026-12-16
decision named two `tests.yml` checks "until DeFiScoring/website#572 lands". DeFiScoring/website#698 (`CI verdict`)
merged on 2026-12-18, so the single check replaces them.

**Open decision:** required approvals, 0 or 1 (`required_approvals` is `null`
in the policy). The bodies below use **0**. With 1, every PR needs an
approving review from someone other than its author.

## State on 2026-12-19 (read-only)

- `GET repos/DeFiScoring/website/branches/main` → `"protected": false`.
- `GET repos/DeFiScoring/website/rules/branches/main` → `[]`.
- `node scripts/branch-policy.mjs compare` on those responses:
  `main-unprotected`, `pull-request-not-required`,
  `required-check-missing:CI verdict`, `force-push-allowed`,
  `deletion-allowed`.
- `node scripts/branch-policy.mjs shape` → `branch policy: ok (CI verdict)`.
- `CI verdict` reports on pull requests from GitHub Actions: check run
  155763686524 on the head of DeFiScoring/website#1160, app id 15368, success
  (2026-12-19 11:33 UTC).

## State on 2026-12-23 (read-only)

The ruleset exists and is active (id `30212571`), as in option 1b with one
difference: `strict_required_status_checks_policy` is `false`. `compare`
reports only `not-up-to-date-and-no-queue`. To finish, open the ruleset in
Settings → Rules → Rulesets and tick "Require branches to be up to date
before merging". The owner confirmed that choice on 2026-12-23.

## Preconditions

- [ ] `node scripts/branch-policy.mjs shape` prints `ok` on the current `main`.
- [ ] `CI verdict` appears, from app 15368, on the last few PRs (Checks tab).
- [ ] Open PRs whose branch predates `ci.yml` (before 2026-12-18) will not
      report `CI verdict` until `main` is merged into them. List them first
      and warn their authors.
- [ ] The approvals decision above is made.
- [ ] `gh auth status` shows an admin account for DeFiScoring/website.

## Option 1 (recommended): a repository ruleset

Rulesets are what `scripts/branch-policy.mjs compare` reads in full (pull
request, checks with their producer, up to date, force push and deletion).
With classic protection the compare reports `not-up-to-date-and-no-queue`
even when `strict` is on, because `GET branches/main` does not return
`strict`.

### 1a. Rehearse on a throwaway branch

```bash
git push origin origin/main:refs/heads/protection-rehearsal
```

`ruleset-rehearsal.json` (the same as 1b except name and target):

```json
{
  "name": "protection-rehearsal (DeFiScoring/website#549)",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["refs/heads/protection-rehearsal"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false } },
    { "type": "required_status_checks", "parameters": {
        "strict_required_status_checks_policy": true,
        "do_not_enforce_on_create": false,
        "required_status_checks": [ { "context": "CI verdict", "integration_id": 15368 } ] } }
  ]
}
```

```bash
gh api --method POST repos/DeFiScoring/website/rulesets --input ruleset-rehearsal.json
```

Note the returned `id`. Then open two PRs into `protection-rehearsal`: one
clean (must become mergeable only after `CI verdict` passes) and one with a
deliberately failing test (must stay blocked). Also try
`git push origin HEAD:protection-rehearsal` directly (must be rejected).
Delete the rehearsal ruleset afterwards:

```bash
gh api --method DELETE repos/DeFiScoring/website/rulesets/<rehearsal-id>
```

### 1b. Apply to `main`

`ruleset-main.json`:

```json
{
  "name": "main protection (DeFiScoring/website#549)",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false } },
    { "type": "required_status_checks", "parameters": {
        "strict_required_status_checks_policy": true,
        "do_not_enforce_on_create": false,
        "required_status_checks": [ { "context": "CI verdict", "integration_id": 15368 } ] } }
  ]
}
```

Create it (a ruleset is created with `POST`; later edits are a `PUT` of the
same body to `rulesets/<id>`):

```bash
gh api --method POST repos/DeFiScoring/website/rulesets --input ruleset-main.json
gh api --method PUT repos/DeFiScoring/website/rulesets/<id> --input ruleset-main.json
```

## Option 2: classic branch protection (`PUT`)

Use this only if you prefer classic protection. Do not apply both.

`protection.json`:

```json
{
  "required_status_checks": {
    "strict": true,
    "checks": [ { "context": "CI verdict", "app_id": 15368 } ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "required_approving_review_count": 0,
    "dismiss_stale_reviews": false,
    "require_code_owner_reviews": false,
    "require_last_push_approval": false
  },
  "restrictions": null,
  "required_linear_history": false,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "block_creations": false,
  "required_conversation_resolution": false,
  "lock_branch": false,
  "allow_fork_syncing": false
}
```

```bash
gh api --method PUT repos/DeFiScoring/website/branches/main/protection --input protection.json
```

## After: checks (read-only, anyone with read access)

```bash
gh api repos/DeFiScoring/website/branches/main > branch.json
gh api repos/DeFiScoring/website/rules/branches/main > rules.json
gh api repos/DeFiScoring/website/branches/main/protection > protection.json   # admin only; a 403/404 body is reported as unknown
node scripts/branch-policy.mjs compare --branch branch.json --rules rules.json --protection protection.json --strict
```

Expect, for option 1: `branch policy: the API's view of main matches
docs/branch-policy.json`, exit 0 (checked offline against the ruleset body
above on 2026-12-19). For option 2, expect `not-up-to-date-and-no-queue` as the
only finding (see the note under option 1); confirm `strict: true` in
`protection.json` by hand.

Then:

- an admin's direct `git push origin HEAD:main` is rejected;
- the next PR shows "Required" next to `CI verdict`;
- `docs/branch-policy.json` `status` can move from `proposed` to `applied` in
  a follow-up PR, with `required_approvals.value` set to the decision.

## Evidence to capture

Post on DeFiScoring/website#549 (and link from DeFiScoring/website#78):
the rehearsal PR links and their results, the ruleset id (or "classic"), the
`compare` output before and after, and the rejected direct push.

## Rollback

| Situation | Action |
|---|---|
| Merges are blocked for a wrong reason (for example `CI verdict` never reports) | Option 1: set `"enforcement": "disabled"` in `ruleset-main.json` and `PUT` it to `rulesets/<id>`, or `gh api --method DELETE repos/DeFiScoring/website/rulesets/<id>`. Option 2: `gh api --method DELETE repos/DeFiScoring/website/branches/main/protection`. |
| One rule is wrong | Edit the body and `PUT` it again. Do not add a bypass actor without recording the reason on DeFiScoring/website#549 (the policy says `bypass: []`). |

Removing protection changes no code and no deployment.
