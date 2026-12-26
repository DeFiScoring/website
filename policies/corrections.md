---
layout: default
title: Corrections policy
permalink: /methodology/corrections/
description: How to report an error in the asset directory or capitalization data, what evidence is needed, how a report is handled and what is published.
noindex: true
sitemap: false
toc: true
crumb: Corrections policy
crumb_parent: { title: Methodology, url: /methodology/ }
---
{%- comment -%}
  Published copy of the corrections policy (#158). The API links here
  (POLICY_URL in worker/lib/corrections.js); the permalink keeps that link
  stable. The full text is docs/methodology/corrections.md; test/corrections.mjs
  checks that this page names the same fields and states as the code.
{%- endcomment -%}
<div class="legal-page" markdown="1">

# Corrections policy

**Version 1.0.0 (beta).** Part of the [methodology](/methodology/#corrections).

Anyone can report an error in the asset directory or in capitalization data. No account is needed. A request names one subject by its canonical id (`ast_…`, `col_…`, `dep_…`, `ent_…`) and one field: `identity`, `ticker`, `display_name`, `legal_name`, `issuer`, `class`, `deployment`, `supply`, `inclusion` (see the [inclusion policy](/methodology/inclusion-policy/)), `relationship` or `other`. A retired, merged or redenominated id can still be corrected; the request attaches to its tombstone.

## Sending a request

A request goes to the API. There is no form on this site yet.

1. Find the id of the subject. [Resolve](/api/#resolve) finds it from a ticker, a name or a contract address.
2. Choose one field from the list above and write the value that you think is right.
3. Add links to [primary sources](#evidence), 10 at most.
4. Put them in this request and run it in a terminal:

```bash Request
curl https://defiscoring.com/api/v1/corrections \
  -H "Content-Type: application/json" \
  -d '{
    "subject_id": "ast_…",
    "field": "issuer",
    "claimed_value": "The value that is right",
    "evidence_links": ["https://…"],
    "reporter_contact": "optional",
    "note": "optional"
  }'
```

The answer has `"recorded": true`, a `request_id` and the state. An answer with `"recorded": false` means that nothing was recorded: correct what the message names, or try again later. You can send 5 requests a minute. [Submitting a correction](/api/#submitting-a-correction) in the API reference shows a request with its answer.

## Evidence

Link primary sources: an issuer filing or attestation, a block explorer page for the contract, or the chain's own documentation. A request without evidence is recorded and waits for it. A claim is evidence to weigh, never authority, including a claim from the issuer itself, and handling a request never implies endorsement of the subject.

## How a request is handled

| State | Meaning |
|---|---|
| `received` | recorded, with its evidence |
| `needs-evidence` | recorded; waits for a primary source |
| `under-review` | a steward is checking it; the subject may show `disputed` |
| `accepted` | applied through the registry's lifecycle operations |
| `rejected` | not applied; the reason category is published |
| `duplicate` | the same claim as an open request; linked, not counted twice |
| `withdrawn` | withdrawn by the reporter |

No response time is promised yet. The median handling time is published, and a target will be set once there is a baseline.

An accepted correction is appended to the registry's history; nothing published is edited in place. A frozen rank snapshot is never edited: if a correction changes one, the snapshot is restated and the restatement is linked from the correction.

## What is published

For each subject, a marker (`none`, `correction-open` or `disputed`) and the log of decided requests. For all subjects, the same log with counts of open, accepted, rejected, duplicate and withdrawn requests and the median handling time. Each entry has the field, the reason category, the old and new value, the effective and recorded times, the evidence reference, the restatement link and the reporter kind (anonymous, or self-declared issuer or other).

The reporter's contact details, note and typed claim are never published.

## Changelog

- **1.0.0 (beta)**: first published version.

</div>
