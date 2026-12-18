# Customer discovery protocol (#542)

Status: **prepared, not started.** Recruitment, sessions and results are human work, authorized by the designated owner. Nothing here assumes how many sessions are run, which segments are chosen or who conducts them.

## Before the first session (checklist)

- [ ] Owner records the option (A defer / B interviews / C interviews plus moderated tasks), the segments, the number of sessions per segment and who conducts outreach. Date it in the #542 decision record.
- [ ] Owner approves this guide and the consent note.
- [ ] Notes storage chosen **outside the public repository**. Only the anonymised summary template (below) is ever committed.

## Segments named in the research (the owner picks)

Funds; lenders and credit teams; custodians; protocol risk teams and vault curators; exchanges; compliance teams; consultancies.

## Interview guide (about 45 minutes)

1. **Context:** role, team size and the decisions they make about digital-asset risk. No employer name is recorded.
2. **Workflow urgency:** the last time they needed a risk view of an asset, protocol or wallet. What they did, how long it took, and what went wrong.
3. **Buying:** who buys tools like this, who uses them, who approves them. Budget owner and procurement steps (security review, legal).
4. **Data and security requirements:** sources they must be able to cite, export formats, retention, SSO, data residency.
5. **Current spend:** what they pay for today (tool category only; no vendor prices are recorded unless the participant offers a public list price, with its source and date).
6. **Reactions** (option C only, after the tasks): what they would cite from the page, and what they would not trust.

Rules: neutral questions; no pitch; no forward-looking promise; no prices offered.

## Moderated tasks (option C, once each journey is usable)

These reuse the fixed questions and task-time protocol of #253. Journeys: #216, #224, #225.
1. Find a named asset's current rating and its as-of time.
2. Compare two assets and say which inputs differ.
3. Export the evidence for one asset and open it.

Record: completion (yes, partial or no), time, and where they hesitated. Never record screen content showing personal data.

## Consent and data-handling note (read before each session)

> We are researching how risk teams evaluate digital-asset risk tools. Taking part is voluntary and you can stop at any time. With your permission we will take notes (and, only if you agree, a recording). Notes are stored privately, are seen only by the DeFi Scoring research team, and are deleted after the research ends or on request. Anything we publish is anonymised: no name, employer, contact detail or identifying quote. You can ask us to delete your notes by e-mail at any time. *(Retention period and contact address: owner to fill in before use.)*

## Public summary template (the only artifact committed)

```
Session id: S-<n> · date · segment · option (B/C)
Workflow urgency: <one line>
Buyer / user / approver: <roles only>
Requirements raised: <list>
Task results (C): <completion/time per task>
Hypotheses touched: H<n> supported | contradicted | no signal
Unfavourable findings: <list; linked from #216/#224/#225 as relevant>
```

## Packaging hypotheses (none assumed true)

| # | Hypothesis | Status | Evidence that would promote it to an issue |
|---|---|---|---|
| H1 | The research's four-tier ladder fits buyers better than the current four tiers (`worker/lib/tiers.js`) | untested | A majority of sessions in a chosen segment describe a buying path that maps to the ladder |
| H2 | The pricing unit should be the workspace (vs assets monitored, API usage or portfolio size) | untested | Participants name the unit their budget is set in |
| H3 | Team workspaces are wanted | untested | Repeated requests in the buyer/approver answers |
| H4 | SSO for customer organisations is required to buy | untested | Named as a procurement blocker |
| H5 | Service levels by tier are expected | untested | Named as a requirement, with the level asked for |
| H6 | SDKs are wanted | untested | Integration-first workflows observed |
| H7 | Committee report templates are wanted | untested | Participants describe presenting to a committee |

Any change to tiers or prices is its own decision. It is made with `test/claims.mjs` and the #223 tier fixtures updated in the same change, never here.
