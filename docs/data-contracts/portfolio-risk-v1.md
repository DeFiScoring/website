# Portfolio risk routes (#230, #231)

Status: **built, off by default.** `handleV1` serves these routes only when
`PORTFOLIO_RISK_API_ENABLED` is `"true"`. Until then every path is the typed 404.

| Route | Access | Answer |
|---|---|---|
| `GET /api/v1/portfolios/{id}/lookthrough?as_of=&depth=` | signed in, owner | v1 envelope, [lookthrough.md](lookthrough.md) |
| `GET /api/v1/portfolios/{id}/lookthrough/runs?limit=&after=` | signed in, owner | v1 envelope, `data.runs[]` |
| `GET /api/v1/portfolios/{id}/concentration?by=&as_of=&depth=` | signed in, owner | v1 envelope |
| `GET /api/v1/portfolios/{id}/analysis?as_of=&depth=&scenario=&asset_id=&discount=` | signed in, owner | `portfolio_analysis`, [portfolio-adapter.md](portfolio-adapter.md), plus `run` |
| `GET /api/v1/scenarios/templates` | public | `{ templates[], not_runnable[], disclaimer }` |
| `POST /api/v1/scenarios/run` | signed in, Pro or higher | `{ ok, run, input_run, already_stored }`, 201 when new, 200 when already stored |
| `GET /api/v1/scenarios/runs/{run_id}` | signed in, owner | `{ ok, run, lookthrough_run_id }` |

Code: `worker/handlers/portfolio-risk-v1.js`. Tables: migration 0066.
Test: `test/portfolio-risk-v1.mjs`.

## Where the numbers come from

The routes read stored look-through runs. They never price a holding and never
accept prices, depth or reserve evidence from the request.

- A read uses the latest run dated at or before `as_of`. A later run is never
  used for an earlier date.
- `?run=lkt_…` reads one stored run by its look-through id, on both routes. It
  takes no `as_of` or `depth`. A run that is not stored is 404 with
  `error.field: "run"`; no other run stands in for it. The id covers the figures
  and not the date, so when two runs share it the first one stored is read.
- `/lookthrough/runs` lists the stored runs, newest date first, so a caller can
  find the id for `?run=`. Each row has `run_id`, `lookthrough_id`, `as_of`,
  `currency`, `depth`, `stored_at` and `opened_by_id`, and no figure. When two
  runs share a look-through id, only the one that `?run=` opens has
  `opened_by_id: true`. `limit` is 1 to 100, 50 if left out. `links.next` is the
  next page, or null. A portfolio with no stored run is `empty`.
  The portfolio page reads this list only when the reader opens it.
- `/analysis` is the one read of `/research/portfolio/`: totals, positions, every
  concentration and what is left out, from the latest stored run. It prices
  nothing. Without a run it is `422 insufficient_inputs`. With `scenario=` it shows
  a scenario of that run only if the member ran it before; reading runs nothing
  and uses no quota. `scenario` is null otherwise. After a change in the holdings
  it lists `positions_changed_since_run`.
- Holdings with no run are `unavailable`, with no figure. A portfolio with no
  holdings is `empty`, with no sample rows.
- A portfolio with a wallet that nobody has read yet is `unavailable`, not `empty`.
- `data.run` states `run_id`, `as_of`, `currency`, `positions_changed_since` and
  `snapshot`. `snapshot` names the sealed snapshot the run was made from (`job_id`,
  `view_hash`, `status`, `membership_version`, `superseded`), or is null for a run
  made another way. `input_run` of a scenario has the same field.
  When holdings changed after the run, a `populated` answer becomes `stale`. For
  a historical read the field is null.
- A run keeps its positions (holder hashed), the relationships it reached, and
  its currency. It can be recomputed at any depth without the registry.

## From a snapshot to a run

`worker/lib/portfolio-view-run.js` turns one sealed snapshot
([portfolio-v1.md](portfolio-v1.md#snapshots)) into one stored run. The run's
`price_snapshot_id` is the snapshot's hash, so every figure leads back to the
membership version, wallet reads and prices it came from. No route calls it: the
collector that will read chains does not exist yet.

`sealAndRecord()` seals and records. If the caller stops between the two steps,
`recordViewRun()` finishes the work. Each snapshot version has one run, the first
one stored. Repeating either call returns it, also when holdings or the registry
have changed since. A corrected snapshot gets its own run; the earlier run still
opens with `?run=`. A version that was corrected before its run was stored gets
none (`view_superseded`), so withdrawn figures never become the newest ones.

| Input | In the run |
|---|---|
| wallet not read, paused or imported | one `unavailable` row |
| wallet read, no holding | no row: a known zero |
| asset with no single USD price read by the cutoff, or no token facts | `unpriced` |
| price more than 24 hours before the cutoff | `stale`, value shown |
| two different rows for one asset in one wallet, or a row with debt fields | `unavailable` |
| recorded holding whose wallet the snapshot read | left out: the wallet read stands |
| recorded holding with no stated holder, when a wallet holds the same asset on that chain | `unavailable`: it may be the same holding |
| recorded holding confirmed after the cutoff | `unavailable` |
| inputs from two chain branches, or no relationships | no run |

For such a run, `positions_changed_since` is true after a wallet change, a
corrected snapshot, or a recorded holding added, replaced or removed.

`worker/lib/portfolio-alert-source.js` reads the stored runs as a dated series for
the two portfolio alert metrics, one point per date and the corrected run where
there are two. A run with an unread holding or an old price is a gap: it neither
raises nor clears an alert. The alert scan (#227) does not read it yet.

`test/portfolio-qualification.mjs` runs the whole path through the routes, and
checks the totals of 1,500 random portfolios against exact fractions.

## Scenarios

Body: `{ template_id, template_version, subject: { type: "portfolio", id }, horizon?, parameters, thresholds?, as_of? }`.
For a composite, send `shocks[]` instead of the template fields.
Unknown fields are refused.

- A run is dated by its look-through run. The same request on the same inputs
  returns the same `run_id` and the stored document. It counts once against
  `simulator.runs.day`. A refused request does not count.
- Results are in USD. A look-through run in another currency is refused.
- A class shock leaves out holdings when it is not known whether the asset is
  pegged. They are listed in `excluded`.
- `redemption_run` is listed so its assumptions can be read. It cannot run,
  because no reserve evidence is stored (#515).

| Error | Status |
|---|---|
| `invalid_request`, `invalid_as_of`, `invalid_json`, `parameter_out_of_bounds` | 400 |
| `upgrade_required` | 402 |
| `not_found`, `unknown_template` | 404 |
| `template_version_retired` | 409 |
| `payload_too_large` | 413 |
| `insufficient_inputs` (names what is missing), `template_not_available` | 422 |
| `quota_exceeded` | 429 |

## The page

`/dashboard/stress-lab/?portfolio=prt_…` is built only when `stress_lab` is true
in `_config.yml` (off by default). It runs one template at a time and prints the
server's answer. `&run=scn_…` reopens a stored run. A refused run prints no
figure.

The card at the top asks `GET /api/v1/portfolios` for the portfolios to choose
from, and choosing one reloads the page with `?portfolio=`. Signed out, it links
to sign-in and back. With no portfolio yet, it links to `/dashboard/portfolios/`
where `portfolios_page` is true. That list needs `PORTFOLIO_API_ENABLED`; a 404
is shown as "not available yet", and a link with `?portfolio=` still works. Until
a portfolio is chosen, the settings are hidden and a labelled sample on invented
holdings is shown. The portfolios page links here with its portfolio chosen.

Shares (discount, depth, deviation, recovery) are entered and printed in percent.
The request and the stored run keep them as fractions.

Tests:
`test/stress-lab.mjs` and `test/stress-lab-browser.mjs`.

## How long runs are kept

A saved scenario run is kept for 365 days from when it was created (owner
decision, 2026-12-23). The daily `retention-prune` job then deletes it. That step
is off until `SCENARIO_RUN_PRUNE_ENABLED` is `"true"`. A link to a deleted run
answers `not_found`. Running the same request again stores it again and counts
against the daily limit. Look-through runs are not covered. Deleting the account
deletes both.

## The research assistant page

`/dashboard/research-assistant/?portfolio=prt_…` (#806) is built only when
`research_assistant` is true in `_config.yml` (off by default). After the person
allows it, the page reads the look-through, then runs `price_shock` with the fall
and holdings they chose, and prints the stored run in fixed wording. No AI
service is called. Each statement cites its figure; the claim shapes are those of
`worker/lib/risk/explanation-eval.js`, and the test checks them with `checkDraft`.
A run that does not match the question, or that used another look-through than the
one read, is refused with no figure.

Before any figure is shown, `assets/js/pro/research-assistant-verify.js`
recalculates the run with exact decimals: the totals must add up, the change must
be the stated fall, and every affected row must be one the page read, at the same
value. It then checks that each amount and percentage in the wording is the cited
one. If any of this fails, the page says the calculation did not pass the check
and shows no figure. It cannot tell whether the stored values themselves are
right; that depends on their sources.

If the session ends or changes to another account, the portfolio, the questions
and the answer are cleared.

Permission lasts until it is withdrawn or the page is left. It is not stored.
Challenge and human review are not offered, because nothing stores or receives
them yet. AI-written drafts wait for the owner's provider decision on #806.

"Something looks wrong?" saves a plain-text copy of the answer on the device
(`reviewCopy()`), with each statement, its evidence, the disputed statement and
an optional note. It passes the same two checks as the page, and nothing is
sent: no route receives a challenge yet, and no reviewer is named (#806).

Tests: `test/research-assistant-page.mjs` and `test/research-assistant-browser.mjs`.

## Before this can be switched on

1. Migration 0066 is applied (owner).
2. Something writes look-through runs. That needs a stored price snapshot and a
   rule that turns `registry_relationships.ratio` (units) into a share of value.
   The rule belongs to #110 and #113; none is assumed here.
3. Liquidity, oracle, bridge, issuer and network scenarios also need stored depth
   evidence and dependency edges. Until then they answer 422.
4. `SCENARIO_RUN_PRUNE_ENABLED` is set to `"true"`, so old runs are deleted (below).
