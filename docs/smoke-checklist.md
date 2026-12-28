# Live smoke checklist

Everything in the redesign — phases 0 and A–G — was verified against `_site`
served locally in Chromium with a stubbed API. That is real verification of
rendering and behaviour, but it is **not** verification of production: the
agent environment's egress proxy rejects both `workers.dev` and
`defiscoring.com`, so nothing here has ever been opened against the deployed
site.

This is that pass. It is ordered so a failure early explains the failures
below it — if step 0 fails, nothing else means anything.

Each item names **what proves it**, because the point is not "does the page
look right" but "does the real worker return the shape the stub returned".

---

## 0. Which host actually serves?

Open both:

- `https://defiscoring.com/`
- `https://defiscoring.guillaumelauzier.workers.dev/`

| Result | Meaning |
|---|---|
| Both serve | Cutover complete; the workers.dev alias still answers. It is the same production Worker with production bindings, not an isolated staging copy. Continue. |
| Apex only | Fine. `workers_dev: true` is now set in `wrangler.jsonc`, so the alias returns on the next deploy. |
| workers.dev only | DNS cutover has not finished — see `docs/DEPLOYMENT.md`. |
| **Neither** | **The site is down.** Stop and fix before anything else. |

Also check `https://defiscoring.com/health` returns `{"ok":true}`, and that
`curl -sI https://defiscoring.com/` shows **no** `x-github-request-id` header
(that header means GitHub Pages is still answering, not the Worker).

## 1. Is the backend reachable at all?

`/dashboard/` with a wallet connected. The five pillars must render with real
values, not the empty state.

This is Phase 0's whole premise: `API_BASE === ""` was being read as "no
backend" rather than "same origin", so the dashboard had never rendered the
five-pillar score. If this fails, everything below is meaningless.

## 2. The credential

`/dashboard/score/` — gauge, band pill carrying **glyph + label + colour**,
coverage strip, five pillar cards, and the adjustments ledger reconciling on
screen to the number above it.

A wallet at 850 shows the clamp row; most will not. Do not treat its absence
as a failure unless the wallet is actually at a clamp.

Then sign out and open `/dashboard/score/?wallet=<addr>` for any address with
some history. It must show "Public score for 0x…" with the score, the coverage
and the five pillars, without a sign-in and without a dialog in front of it.
No balance, position or history may appear. The same page opens from the
address field on the home page.

## 3. The unscored state

Same page and `/dashboard/`, with a wallet that has never been scored. It must
read **`Not scored`** in **`#7c8a9b`** in both places. That was the one
deliberate visible copy-and-colour change in Phase C, and the two surfaces
used to disagree.

## 4. Badge and share card

Open each **as its own document** — not inlined into a test page:

- `/badge/<addr>.svg`
- `/card/<addr>.svg`

Every badge SVG contains `<clipPath id="r">`; inlining several into one HTML
document makes every `url(#r)` resolve to the first one, which looks exactly
like text clipping. Served individually each is its own document, so this is
only ever a harness artefact.

Check the chip row (`Coverage … · Band … · Model …`) and the SVG mark inside
the gauge. Then an **unscored** address: 200, grey card, and **no chip row at
all** — three chips asserting ignorance make an unscanned wallet look like a
data failure.

`/share/<addr>` must send you on to `/dashboard/score/?wallet=<addr>`, the
public score of that address. With `?stay=1`, which is how the Share button on
the score page opens it, the page must stay and show the card.

Then paste a card URL into Slack or Discord. The mark is `<path>` geometry
precisely because their renderers have no font we control; `★` and `◆` are
outside WGL4 and would tofu.

## 5. Badge embed snippets

`/badge/`, paste an address, and check the three snippets (Markdown, HTML,
BBCode) are **absolute** — `https://defiscoring.com/badge/0x….svg`.

Paste the Markdown one into a real GitHub README or gist preview and confirm
the image loads. Relative URLs render fine on our own page and 404 everywhere
they are actually meant to be used, which is how this shipped broken.

## 6. Community votes

`/dashboard/risk-profiler/`. The vote widgets must show real aggregates. If
any reads **"Worker URL not set on this page."**, the same-origin fix has
regressed.

## 7. Alerts

`/dashboard/alerts/`:

- **Webhook (Plus)** appears in the list of channel types on every plan. On Pro,
  adding one says that webhooks are part of the Plus plan, and adds nothing.
- The list of triggers has no protocol events: nothing feeds them yet, and the
  API refuses such a rule.
- Create a rule with the health factor `1,3`; the message and the row name
  1.3. A price of `1,800` is refused at its field.
- The table renders `last_value`, when that was read ("last reading"), and the
  cooling-down state. While nothing can be read, both stay as they were. A rule
  that is armed, matching and still silent is the state that confuses people
  most, so it must not read as "not firing".
- Turn a rule off and on again. Its switch reads **Off**, then **On**, and a
  message at the bottom of the screen names the rule each time.
- At 390px every channel and rule is a card, with the switch and Remove in
  view. Nothing scrolls sideways.
- A new channel reads **Not confirmed** and has a field for the 8-digit code
  that was sent to it. Someone who signs in by email can add that address
  without a code: it reads **Confirmed** at once. Google sign-in stores no
  address, so there a code is sent.
- Adding a destination again does not add it twice. The page says that it is
  already in the list, and no second code goes out.
- The rule form has one box for each kind of channel, with every destination of
  that kind in it: a rule stores the kind and goes to all of them. On Pro a
  webhook from an earlier Plus plan is named there and cannot be chosen.
- `abc` as a threshold, or `1,800` as a price, is refused at its field, and
  nothing is stored.
- Remove asks first, in the row, for a channel and for a rule.
- After a paid plan has ended, the page says that the alerts are paused. The
  rules and channels are still listed and can be removed, but none can be added
  or confirmed, and nothing is sent until there is a paid plan again.

**With real receivers (owner).** The tests stand in for mail, Telegram and the
endpoint, so only this shows that messages arrive. Use a Plus account, a
mailbox you do not sign in with, a Telegram chat that has never opened the bot,
and an endpoint that logs its requests and answers 200.

1. Add all three as channels. The mail names the site, and its subject does not
   show the code. The endpoint logs a `channel.confirmation` event whose
   signature matches the secret that the page showed once (`api.md`, section 6).
   **Done** at the secret leads to the field for the code of that channel.
   The Telegram row says to press Start and links to the bot: do that, then
   choose **Send a new code**.
2. Enter one wrong code. The row says how many tries are left. Enter the right
   codes. Each row changes to **Confirmed**.
3. Add a token price rule for all three channels, with a limit far above the
   price. It fires at its first reading, so after the next scheduled run (every
   5 minutes) the alert is in the mailbox, in the chat and in the endpoint's
   log, and **Recent triggers** lists it three times as **Sent**, each time with
   the channel it went to.
4. Remove the rule and the channels.

`/dashboard/watchlist/`:

- "N of LIMIT watched" stands under the form. One wallet more than the plan
  includes is refused right there, with the plan's number and **See plans**.
- Remove asks first, in the row: "Remove 0x1234…abcd?" with **Remove** and
  **Keep**. The next wallet, or the form after the last one, then has focus.

## 8. Chrome

Sidebar shows `Curated dossiers · records under review` on the RWA group and
`Scores read 5 chains`. Footer tagline names the chains.

## 9. Dashboard home

`/dashboard/`:

- Contribution bars **differ per pillar** — this chart used to plot the same
  five weights for every wallet on the platform.
- The watched-wallets tile reads from `/api/quota`.
- The trend either draws, or says *the chart library did not load*. It must
  never say "no snapshots yet" when snapshots exist — that is a false
  statement about the user's own data.

## 10. Landing page

`/`:

- Gauge animates to **712**, labelled `Good · B`, and the pillar strip below
  it reads 65 / 90 / 79 / 85 / 50 with Governance marked estimated and
  coverage 90%. Those numbers are checked against the engine by
  `test/facts.mjs`; this is confirming they render.
- At 390px: no horizontal scroll, guarantees stack.
- No "private beta", "no signups", or "free" claim anywhere. Also check the
  Google rich result for the site — the FAQ JSON-LD is republished by search
  engines, so a stale answer outlives the page.

## 11. Pricing

`/pricing/` at 390px: **no horizontal scroll**, compare table restacks per
tier, Enterprise in its own strip.

Signed in: `#pr-current-plan` names the plan, and that plan's card shows the
words "Current plan" in place of its button. On a paid plan the other cards
read "Change plan" and open the Stripe billing portal; "Upgrade to …" appears
only on Free. Signed out: the plan line stays hidden, and "Upgrade to Pro"
leads to `/account/`, which says that you will return to checkout for Pro.
After signing in there the checkout opens by itself. `/pricing/?checkout=pro`
opened from any other link opens none: it shows "Continue to Pro checkout".

## 12. API keys — unblocked (migrations applied 2026-09-16, see §B)

Issue a key in `/dashboard/settings/`, then:

```
curl -H "Authorization: Bearer dfs_live_…" \
  "https://defiscoring.com/api/wallet-score?address=0x…"
```

- Plus account → `200`.
- Free or Pro key path → `402 api_access_not_in_plan`.
- Exhausted budget → `429 api_quota_exceeded` **with a `Retry-After` header**.

This is the item that decides whether the pricing page can honestly add
"100 API requests/day" to the Plus column. It is deliberately absent today.

---

# Infrastructure actions

Two still pending — A and C. B (migrations) was completed on 2026-09-16 and is
kept below for the record, and for the lesson about not trusting the ledger.

## A. Restrict Workers Builds to `main` — first

Cloudflare dashboard → Workers & Pages → `defiscoring` → Settings → Builds.
Set the production branch to `main` and disable non-production branch builds.

**Still the first thing to do.** Every draft PR in this effort deployed
straight to production — the Cloudflare bot posted "Deployment successful" on
drafts #41 and #42 before either was reviewed, and again on #44. The original
reason to sequence it before the migration has passed (the migrations are
applied), but the exposure it describes has not: an unreviewed branch still
deploys to production the moment it is pushed.

## B. Migrations — DONE, and the old instruction here was wrong

**Resolved 2026-09-16.** `0009`–`0013` are applied to production D1 and
`d1_migrations` now records `0001`–`0013`. Nothing to run.

This section used to say: run `npm run migrate:remote`, and "wrangler applies
only unapplied migrations, so this should report `0013` alone; `0001`–`0012`
are already live." **Both halves were false**, and the instruction would have
failed if anyone had followed it:

- Production was missing **five** migrations, not one: `0009` (admin tables),
  `0010` (`alert_channels.secret`, without which webhook delivery — a Plus
  feature — could not store its signing secret), `0011` (the alert-deliveries
  audit rebuild), `0012` (`watched_wallets`), `0013` (api keys). `0012` is what
  crashed the 15-minute re-score cron every tick with
  `D1_ERROR: no such table: watched_wallets`.
- `d1_migrations` only recorded `0001`–`0005`, yet the tables from `0006`,
  `0007` and `0008` existed — they had been applied out of band. So wrangler
  believed `0006` onward were pending and would have re-run them. `0006` and
  `0007` are fully `IF NOT EXISTS` and would have passed, but `0008` is a bare
  `ALTER TABLE wallet_connections ADD COLUMN tags TEXT` and SQLite has no
  `ADD COLUMN IF NOT EXISTS` — it would have failed with "duplicate column
  name: tags" and aborted the run partway.

**The lesson worth keeping: never trust `d1_migrations` as the record of what
production actually has.** Check the schema itself. These are the queries:

```sql
-- what the ledger claims
SELECT id, name, applied_at FROM d1_migrations ORDER BY id;
-- what is actually there
SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;
-- and for the ALTER-only migrations, which add no table
SELECT COUNT(*) FROM pragma_table_info('wallet_connections') WHERE name='tags';      -- 0008
SELECT COUNT(*) FROM pragma_table_info('users')           WHERE name='suspended_at'; -- 0009
SELECT COUNT(*) FROM pragma_table_info('alert_channels')  WHERE name='secret';       -- 0010
SELECT "notnull" FROM pragma_table_info('alert_deliveries') WHERE name='channel_id'; -- 0011 → 0 once applied
```

**If a future migration is ever applied by hand, record it** in the same
transaction-of-thought:
`INSERT OR IGNORE INTO d1_migrations (name, applied_at) VALUES ('00NN_x.sql', datetime('now'));`
An unrecorded migration is how this drift started.

**Use `--remote`.** `npm run migrate:local` writes to the miniflare copy and
its output looks identical.

Historical note — until this was applied, `authenticateApiKey`'s first
statement selected from a table that did not exist, so **every API key
errored**. That is no longer true, which means the Plus "100 API requests/day"
claim is now enforceable and can go on the pricing page once smoke item 12
passes against a real key.

## C. Set our nodes and `MORALIS_KEY`

```bash
wrangler secret put RPC_URL_1
wrangler secret put RPC_URL_10
wrangler secret put RPC_URL_42161
wrangler secret put RPC_URL_8453
wrangler secret put RPC_URL_137
wrangler secret put MORALIS_KEY
```

Paste each value **at the interactive prompt**. Never as a command argument, an
environment variable, or into any agent prompt — prompts are stored in history.

The first five are the JSON-RPC addresses of our own nodes (Ethereum, Optimism,
Arbitrum One, Base, Polygon). `MORALIS_KEY` gives the token lists, which a node
does not have. No wallet score is stored without the last five; Ethereum falls
back to the public address in `wrangler.jsonc` (`SECRETS.md`).

**Deploy first, then set them.** Merge or start `.github/workflows/deploy.yml`
(Actions → "Deploy to Cloudflare" → Run workflow; `npm run deploy` is disabled,
#548), and run the commands above as soon as its `upload` job has finished.
`wrangler secret put` changes the version that is serving, at once: no further
deploy is needed.

Then check, in this order:

1. `/api/portfolio/_diag?address=<any public address>` shows each name as
   `true` under `keys_present`.
2. `/health` names the same release as before.
3. Actions → "Deploy to Cloudflare" → Run workflow with `verify_only` checked
   passes for that release (`docs/publishers.json`, `owner-worker-secrets`).

Then run this checklist top to bottom.

## D. Evidence manifest orphan check (#196)

Read-only. Counts published observations (`observations.state = 'current'`)
whose evidence reference (`raw_hash`, the envelope's `raw_ref`) has no
`evidence_objects` manifest row. An expired manifest row is a tombstone and
still counts as present. Rows with no `raw_hash` carry no reference and are
not counted here. The release expectation is `0`.

<!-- evidence-orphan-query:start -->
```sql
SELECT COUNT(*) AS orphan_references
FROM observations AS o
WHERE o.state = 'current'
  AND o.raw_hash IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM evidence_objects AS e WHERE e.ref = o.raw_hash);
```
<!-- evidence-orphan-query:end -->

`test/evidence-runtime.mjs` runs exactly this text, read from between the
markers above, against migrations `0020` and `0032`: `0` on a consistent
fixture, `1` after one orphan reference is added. That proves the query, not
production coverage. No publisher writes `raw_hash` from a stored object yet,
so until one exists a `0` here says nothing about real evidence.

## Wallet sign-in and linking

Wallet sign-in uses the existing SIWE flow: request `GET /api/auth/nonce?address=<address>`, sign the message, then submit it to `POST /api/auth/verify`.

To **link another wallet** after the account identity upgrade, request `GET /api/auth/nonce?intent=link&address=<address>` with a session authenticated within the last ten minutes. Have the wallet sign the returned nonce in a SIWE message with the statement `Link this wallet to your DeFi Scoring account.` Submit the message and signature to `POST /api/wallets/link` with the same session cookie. Existing linking clients must add the intent parameter. Each challenge is single-use and specific to its purpose. A wallet already owned by a different account returns HTTP 409. Removing a secondary wallet revokes sessions opened with it.
