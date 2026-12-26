# Issue labels: who must act

Every open issue has exactly one of these six labels (#1728). It names the main
thing the issue waits for, not everything.

| Label | The next step belongs to | Use it when |
|---|---|---|
| `ready` | An engineering session | Work that needs no answer, merge or outside party can start or go on now. A held claim on #200 does not change the label |
| `blocked: owner` | The designated owner | It waits for a decision, an approval, an account, a setting or a run that only the owner can do |
| `blocked: hold` | The integrator, after the owner's production run | The code is done or in a pull request, and it waits for the migration hold or the first verified deploy |
| `blocked: pr` | The holder or reviewer of the named pull request | It waits for an open pull request without a migration, or for another issue |
| `blocked: external` | A person or party outside the sessions | It waits for a reviewer, a tester, participants, a device, a legal answer or a vendor |
| `blocked: licence` | The owner and the data provider | It waits for the right to use data (#195, register row 37) |

- An issue with several blockers gets the label of the one that comes first.
- An epic gets the label of its main blocker.
- `ready` never goes on an issue with an open owner question about the work that
  is left.
- Change the label in the same step as the comment that changes the state.

`node scripts/label-audit.mjs` lists open issues with none or more than one of
them. It reads only.
