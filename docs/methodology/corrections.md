# Corrections policy

**Version 1.0.0 (beta).**
Published at `/methodology/corrections/` from `policies/corrections.md`, which the API links; `test/corrections.mjs` keeps the two in step.
- Code: `worker/lib/corrections.js` and `worker/handlers/v1/corrections.js`.
- Storage: `migrations/0036_correction_requests.sql`.
- Issue #158.

Anyone can report an error in the asset directory or in capitalization data.
This policy says:
- what can be corrected;
- what evidence we need;
- how a report is handled;
- what is published afterwards.

## What can be corrected

A request names one subject by its canonical id (`ast_…`, `col_…`, `dep_…`,
`ent_…`) and one field:

| Field | Covers |
|---|---|
| `identity` | the wrong asset, collection or deployment, or two records that are the same thing |
| `ticker`, `display_name`, `legal_name` | names |
| `issuer` | the issuing entity, or an issuer link that should not exist |
| `class` | the asset class or a control facet |
| `deployment` | a contract address, chain or decimals |
| `supply` | a supply figure or its definition |
| `inclusion` | an exclusion or unranked decision (see the [inclusion policy](inclusion-policy.md)) |
| `relationship` | wrapping, bridging, redenomination or merger links |
| `other` | anything else about a published fact |

A retired, merged or redenominated id can still be corrected. The request
attaches to its tombstone.

## Evidence

- **Link primary sources:** the issuer's filing or attestation, a block
  explorer page for the contract, or the chain's own documentation. Use up to
  10 `http(s)` links.
- **A request without evidence is recorded.** It waits in `needs-evidence`
  until evidence arrives.
- **A claim is evidence to weigh, never authority.** This includes a claim
  from the issuer itself. Every request is handled the same way, whoever sends
  it. Handling a request never implies endorsement of the subject.

## How a request is handled

| State | Meaning |
|---|---|
| `received` | recorded, with evidence attached |
| `needs-evidence` | recorded; it waits for a primary source |
| `under-review` | a steward is checking it; the subject may show `disputed` while it is open |
| `accepted` | applied (see below) |
| `rejected` | not applied; the reason category is published |
| `duplicate` | the same claim as an open request; linked to it, not counted twice |
| `withdrawn` | the reporter withdrew it |

We do not promise a response time yet. Median handling time is published (see
below), and a target will be set once a baseline exists.

### How an accepted correction is applied

- A correction is applied **only through the registry's lifecycle operations**
  (#152): correct a name, a class, a supply figure, a relationship or a provider
  mapping; rename, migrate, delist, relist, merge, split.
- **A corrected supply figure is not shown in this log.** The log names the old
  and the new observation. The figure is shown where its licence allows it.
- **Registry history is appended to, never edited.** Anyone reading "as known
  before the correction" still sees what was published then.
- **A frozen rank snapshot is never edited.** If a correction changes one, the
  snapshot is restated (#165), and the restatement is linked from the
  correction.

### Steward actions

Each steward action is recorded with:
- the actor (`steward:<id>`);
- the reason category;
- the evidence;
- for an acceptance, the lifecycle event that applied it.

Steward authorization and audit durability are defined in #117. The route is
described in `docs/data-contracts/corrections-admin.md`.

Concurrent actions: each action is recorded only if the request's latest
action is still the one it was decided from (compare-and-set on
`action_id`). When two stewards, or a steward and the reporter, act on the
same request at once, exactly one action is recorded. The other gets
`rejected-conflict` and must re-read. An acceptance's lifecycle event key
defaults to `corr:<request_id>`, so two racing acceptances cannot apply
the correction twice. The decision and its registry change are
stored in one batch, so neither can exist without the other.
Tested in `test/corrections.mjs` ("concurrent steward updates").

### Issuer and relationship corrections

An accepted `issuer` or `relationship` correction is applied with the
`repoint-relationship` lifecycle operation (#152): the old link is closed at
the effective time and a new one opens. Nothing is deleted, so reads as known
before the correction still show the old link. Tested end to end in
`test/corrections.mjs` ("issuer correction").

## What is published

- **Per subject** (`GET /api/v1/assets/{id}/corrections`):
  - the marker: `none`, `correction-open` or `disputed`;
  - the log of decided requests.
- **Globally** (`GET /api/v1/corrections`): the same log for all subjects,
  with counts of open, accepted, rejected, duplicate and withdrawn requests,
  and the median handling time (received → decision).
- **Each log entry** has:
  - the field and the reason category;
  - the old and new value, taken from the registry event that applied it;
  - effective and recorded times;
  - the evidence reference;
  - the restatement link;
  - the reporter kind: anonymous, or self-declared issuer or other;
  - for an accepted entry, `known_at`, the time the registry recorded the change. Its `links.before` and `links.after` read the subject with `?known_at=` just before and at that time. Those reads show the record as published without and with the correction, and they stay the same later. A rejected entry changed nothing, so these are null.

A request changes no published value until it is accepted: an open request only shows the marker. Rejected and withdrawn requests leave the record as it was, and withdrawn requests are not in the decision log. If the field changes for another reason while a request is open, acceptance replaces the value current at that time, and the entry's old value says which value that was.

Steward actions have no public route. A `POST` carrying steward fields is treated as a new intake, and `PUT`, `PATCH` and `DELETE` return 405.

## Never published

- the reporter's contact details;
- the reporter's note;
- the claimed value, as typed.

These are stored for the steward, and tests check every public response for
them. Text is stored exactly as sent and is never interpreted as markup.

## Sending a request

`POST /api/v1/corrections` with JSON:

```json
{ "subject_id": "ast_…", "field": "issuer", "claimed_value": "…",
  "evidence_links": ["https://…"], "reporter_kind": "anonymous",
  "reporter_contact": "optional", "note": "optional" }
```

- **No account is needed.** Intake is rate-limited per IP, like the existing
  issue-report route.
- **The answer** is `202` with a `request_id` and the state.
- **If storage is unavailable,** the answer is `503` with `recorded: false`,
  and nothing was recorded.
