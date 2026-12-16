# 12. Public claims, trust page and permitted use: verification (#539–#545, #820, #823)

**Prepared:** 2026-12-16. Built from branch `claude/gifted-keller-ye8t5b` at `7dff89b1`, with `main` `1fc15193` merged in.
**Method:** `node scripts/build-site.mjs`, which builds the published output into `dist/`. Then the claims lint over that output, reading the source behind each hit, and the Worker code and configuration behind each trust statement.
**Not done here:** no copy was rewritten, no claim published, no register exception extended and no owner decision recorded. One change was made to the register: a duplicate row this pack had added earlier was removed (§20).

Verdicts: **Met**: the evidence in the repository satisfies the item. **Partial**: some of it is satisfied, and the gap is named. **Not met**. **Owner**: only the account holder can supply the evidence.

## Summary

| # | Item | Verdict | Where the evidence is |
|---|---|---|---|
| 1 | Inventory of claims about score meaning, coverage and freshness | **Met** (inventory below) | §1, [`12-claims-lint-2026-12-16.json`](12-claims-lint-2026-12-16.json) |
| 2 | Each score claim linked to a model version and its evidence | **Partial** | §2 |
| 3 | "Real-time" only where freshness evidence supports it | **Not met** (1 own claim) | §3 |
| 4 | No probability language where no probability is estimated | **Met** | §4 |
| 5 | Credit-rating language follows the owner's recorded decision | **Met for now**: the decision is unrecorded, and the exceptions expire 2027-01-31 | §5 |
| 6 | AI claims separate deterministic output from generated commentary | **Partial**: disclaimer fixed 2026-12-16; dashboard badge remains | §6 |
| 7 | Compliance wording implies no compliance score | **Partial**: grade and score labels fixed 2026-12-16; issuer "SEC-compliant" / "MiCA compliant" text remains | §7 |
| 8 | Coverage claims state their cohort and denominator | **Partial** | §8 |
| 9 | Marketing copy does not imply missing inputs are zero risk | **Met** | §9 |
| 10 | #541 data-flow description matches routes and storage | **Not met** (no page; the privacy text is out of date) | §10 |
| 11 | Retention statements match configured behaviour | **Partial** | §11 |
| 12 | Processor statements have current evidence or say owner verification is needed | **Not met**: no dated evidence, and the list is incomplete | §12 |
| 13 | Incident contact has an owner-confirmed destination | **Not met / Owner** | §13 |
| 14 | "System Status soon" promise resolved | **Met** (removed in `2d186f6b`) | §14 |
| 15 | #820 status history separates current status from past incidents | **Not met** (no history exists) | §15 |
| 16 | Recovery wording implies no untested recovery | **Met** on public pages; one prototype caveat | §16 |
| 17 | #823 permitted-use docs separate evidence from compliance conclusions | **Partial**: the cards do; the #823 matrix and fixtures do not exist | §17 |
| 18 | Evidence options for #539 and #545 | **Prepared**, no position taken | §18 |
| 19 | Regulatory review questions for #544 | **Prepared**, no legal conclusion drawn | §19 |
| 20 | Claims lint over the generated pages, findings kept with source links | **Done** | §20 |

## 1. Inventory

**Lint classes.** The lint reads 309 published files and finds 320 claim-class phrases:
- every phrase matches a register row;
- 0 failures and 0 register problems;
- 28 rows are used. 12 are `registered` with an evidence reference. 16 are `exception`: no evidence, but each has an owner issue and an expiry date.

The full per-hit list, with the source file behind each built page, is in [`12-claims-lint-2026-12-16.json`](12-claims-lint-2026-12-16.json).

| Row | Class | Status | Hits | Source files | Owner issue | Expires / review |
|---|---|---|---|---|---|---|
| `ai-driven-disclaimer` | ai_quality | exception | 1 | `disclaimer.md` | #544 | 2027-02-15 |
| `ai-powered-dashboard-badge` | ai_quality | exception | 1 | `dashboard/index.html` | #540 | 2027-01-31 |
| `third-party-soc2-source` | certification | registered | 3 | `assets/js/custody-por.js` ×2, `assets/data/rwa-provenance.json` | — | 2027-06-14 |
| `legal-compliance-grade` | compliance | exception | 3 | `assets/js/legal-compliance.js` ×2, `dashboard/legal-compliance.html` | #544 | 2027-01-31 |
| `rwa-issuer-compliance-text` | compliance | exception | 2 | `assets/js/issuer-due-diligence.js`, `assets/js/legal-compliance.js` | #544 | 2027-02-15 |
| `full-coverage-code-comment` | coverage | registered | 1 | `assets/js/dashboard.js` | — | 2027-06-14 |
| `method-scope-coverage` | coverage | registered | 2 | `assets/js/score-breakdown.js`, `methodology.md` | — | 2027-06-14 |
| `prototype-713-no-coverage-claim` | coverage | registered | 1 | `prototype/713/pass3/Q12Handoff.html` | — | 2027-03-15 |
| `creditworthiness-negation` | credit_rating | registered | 1 | `methodology.md` | — | 2027-06-14 |
| `creditworthy-frozen-scale` | credit_rating | exception | 4 | `api.md` ×2, `api/migration.md`, `methodology.md` | #545 | 2027-02-15 |
| `fico-landing-copy` | credit_rating | exception | 2 | `index.html` ×2 (page and JSON-LD) | #545 | 2027-01-31 |
| `fico-methodology-index` | credit_rating | exception | 1 | `methodology.md` | #545 | 2027-01-31 |
| `fico-site-keywords` | credit_rating | exception | 50 | `<meta>` keywords on 25 pages (from `_config.yml`) | #540 | 2027-01-31 |
| `audited-by-third-party-report` | grade_audit | registered | 6 | `_audits/*.md` | — | 2027-06-14 |
| `audited-input-description` | grade_audit | registered | 2 | `disclaimer.md`, `methodology.md` | — | 2027-06-14 |
| `rwa-issuer-descriptions` | grade_audit | exception | 1 | `assets/js/issuer-due-diligence.js` | #129 | 2027-03-31 |
| `instant-rwa-redemption-term` | immediacy | exception | 5 | `assets/js/liquidity-redemption.js` ×4, `assets/js/state.js` | #129 | 2027-03-31 |
| `instant-site-tagline` | immediacy | exception | 114 | Site tagline on every page, `feed.xml` | #539 | 2027-02-15 |
| `instantly-free-score` | immediacy | exception | 1 | `pricing/index.html` | #540 | 2027-01-31 |
| `live-data-coverage-label` | immediacy | registered | 23 | `assets/js/dashboard.js` ×4, `assets/js/score-credential.js` ×3, `index.html` ×2, prototypes, +8 files | — | 2027-06-14 |
| `not-live-feed-negation` | immediacy | registered | 42 | `assets/data/rwa-provenance.json` ×6, `assets/js/rwa-provenance.js` ×2, +34 files | — | 2027-06-14 |
| `prototype-713-withheld-live-price` | immediacy | registered | 9 | `prototype/713/pass3/*` | — | 2027-03-15 |
| `realtime-third-party-product` | immediacy | exception | 1 | `dashboard/audits.html` | #540 | 2027-03-31 |
| `realtime-tvl-dashboard` | immediacy | exception | 1 | `dashboard/index.html` | #540 | 2027-01-31 |
| `lending-use-existing-copy` | lending_use | exception | 31 | `index.html` ×5, keywords on 26 pages | #545 | 2027-02-15 |
| `lending-use-rwa-issuer` | lending_use | exception | 1 | `assets/js/issuer-due-diligence.js` | #129 | 2027-03-31 |
| `prototype-713-not-credit-decision` | lending_use | registered | 9 | `prototype/713/pass2/*`, `pass3/*` | — | 2027-03-15 |
| `not-a-probability-negation` | probability | registered | 2 | `assets/js/dashboard-score.js`, `assets/js/risk-badge.js` | — | 2027-06-14 |

**Claims about score meaning, coverage and freshness that no lint class covers.** These were found by reading the home, pricing, API, methodology and dashboard pages.

| Claim | Where | Backed by |
|---|---|---|
| "Model 2026.11 · 5 chains scored by default" | `index.html:114` (from `_config.yml` `defi.model_version`, `scored_chains`) | `_config.yml`; `test/facts.mjs` pins the chain count |
| "5 Chains scored · 0 Invented numbers · 0 Accounts to scan" | home hero stats | Neutral-default rule (`methodology.md` §1.2). "0 invented numbers" is a claim with no register row; see §9 |
| "Scans Ethereum, Optimism, Arbitrum, Base and Polygon by default — 11 chains supported" | home "chains" section | `_config.yml`. The meaning of "supported" (scanned on request, `tier=all`) is explained only in `api.md` |
| "Score based on N% live data" | dashboard, `methodology.md:51` | `live-data-coverage-label` row; `test/facts.mjs` |
| "Higher means more creditworthy" | `api.md:95`, `methodology.md` | Exception `creditworthy-frozen-scale` (#545) |
| Wallet and Protocol Safety Scores are "computed at request time" | `methodology.md:390` | Code (request-time routes) |
| Protocol data may be up to the staleness budget old ("currently 3 days") | `api.md:227` | `withholdSeconds` in the Worker |
| "Real-time TVL from DeFiLlama" | `dashboard/index.html:177` (built line 391) | Exception only; see §3 |

## 2. Score claims, model version and evidence: Partial

- **Model version shown.** The home hero shows `Model 2026.11` from `_config.yml`, and API responses carry `model` (`api.md:325`). The wallet model card `docs/models/cards/legacy/wallet-credit.md` names `wallet-credit@2026.11`, so the two agree.
- **Gap: the model card is not public.** `docs/` is excluded from the build, so no public score claim links to a model card or validation record. The methodology page is the only public evidence.
- **Gap: the register has no model-version field.** Registered rows cite a test or disclosure, not the model version the claim depends on. A model change therefore does not flag the claims it may invalidate.
- **Not verified:** whether the Protocol Safety Score shows its model version on public surfaces.
- **Maintainer follow-up:** add `model_version` (or "n/a") to register rows of class probability, credit_rating, coverage and immediacy. Fail the lint when it differs from `_config.yml`.

## 3. "Real-time": Not met for one own claim

| Hit | Whose claim | Evidence of freshness | Verdict |
|---|---|---|---|
| "Real-time TVL from DeFiLlama · Spot prices from CoinGecko" (`dashboard/index.html`) | Ours | None published. The values are served through KV caches, and the #254 objectives are all `not_yet_set` (packet 11 §7). #540 requires "real-time" only beside a published latency and cadence measurement | **Not met.** Exception expires 2027-01-31 |
| "Phalcon real-time attack-blocking platform" (`dashboard/audits.html`) | A third party's product description | n/a: describes a vendor | Acceptable as worded. Exception expires 2027-03-31 |
| "Instant" site tagline (114), "free score instantly" (`pricing`) | Ours, immediacy class | Not measured | Exceptions under #539/#540, expiring 2027-02-15 and 2027-01-31 |

The **safe options** are: reword to "TVL from DeFiLlama, cached; see methodology for staleness"; or keep the wording only after #254 publishes a measured cadence. Choosing between them is a copy decision under #540.

## 4. Probability: Met

The only hits are the #524 negation "It does not state a probability of default, loss or exploit." (`assets/js/dashboard-score.js:297`, `assets/js/risk-badge.js:39`), registered as `not-a-probability-negation`. A search of the home, pricing, API and dashboard copy for "likelihood", "chance of" or "odds" found no positive probability claim.

## 5. Credit-rating language: Met against the recorded state, with expiry

- **Recorded decision:** [`docs/decisions/wallet-score-naming.md`](../../../decisions/wallet-score-naming.md) (#545) has **State: undecided**. Today's copy stands, and no new credit, lending or underwriting claim may be added.
- **What is live:** FICO and "creditworthy" wording appears only on the surfaces that card lists: `index.html`, `methodology.md`, `api.md`, `api/migration.md` and site keywords. All of it sits under exceptions owned by #545 or #540. No new surface was found.
- **Expiry:** `fico-*` expires 2027-01-31, and `creditworthy-frozen-scale` and `lending-use-existing-copy` expire 2027-02-15. After those dates the lint fails unless the owner records a choice or the copy changes.
- **Not met: #540's acceptance line.** "No published text calls a score … a credit rating" stays unmet while these exceptions are live.

## 6. AI claims: Not met

**What the code does.** The score values are deterministic: the methodology describes rule-based pillars, and `wallet-credit@2026.11` contains no model inference. Workers AI (`env.AI`, `@cf/meta/llama-3.1-8b-instruct-fast`) is called only by:
- the Risk Profiler (`worker/index.js` `handleProfile`);
- the contract auditor (`handleAudit`, `/api/audit`);
- the chatbot (`handleChatbotMessage`);
- the score-explanation handler (`worker/handlers/explain.js`).

| Surface | Text | Problem |
|---|---|---|
| `disclaimer.md` (built line 103) | "All scores (Risk Scores, Health Scores, Safety Ratings) are generated via proprietary algorithms and **AI-driven analysis**." | Contradicts the code and the methodology: scores are not AI-generated. It presents generated commentary and deterministic output as one thing |
| `dashboard/index.html:13` | "New · AI-powered" over "Get Your AI Risk Profile & Project Recommendations" | Names the feature, but does not say the output is generated text rather than a score |
| `dashboard/risk-profiler.html:61` | "AI summary & recommendations" | Labelled as AI. Acceptable |
| `assets/js/score-breakdown.js` | Template explanations (`EXPLAIN_TEMPLATES`) | Deterministic and not labelled AI. Correct |

**Update 2026-12-16:** the disclaimer is reworded on this branch: "calculated by fixed, rule-based algorithms. No AI model sets or changes a score", plus a paragraph labelling AI-written text as generated commentary that does not change any score. The `ai-driven-disclaimer` exception (and old-format `CR-037`) is removed. Legal-text note: the registers recorded this change as waiting for owner or legal review (#543, #544), so it should be reviewed before merge. The dashboard "AI-powered" badge is unchanged.

The **safe option** is a sentence, on the disclaimer and beside every AI feature, saying the score is computed by fixed rules and that AI-written text is commentary that does not change the score. This needs copy work under #540 and #181. The disclaimer row is owned by #544.

## 7. Compliance wording: Not met

Live under exceptions owned by #544:
- **Module headline.** `dashboard/legal-compliance.html` describes the module as giving a "compliance grade, jurisdiction risk map, regulatory pillars, exposure heatmap, and 8-month compliance trend".
- **Chart label.** `assets/js/legal-compliance.js:331` labels a chart series "Compliance score".
- **Issuer text.** `assets/js/legal-compliance.js:40` and `assets/js/issuer-due-diligence.js:40` show "SEC-compliant" and "MiCA compliant" issuer text.

**Update 2026-12-16:** the module subtitle, chart label and header comment are reworded on this branch: "a research score from public filings and registers (not a compliance determination)", "research review trend" and "Research score (public filings)". The `legal-compliance-grade` exception is removed. The issuer text (`rwa-issuer-compliance-text`, #128) is unchanged, and its proposed rewording is in `docs/claims-register.json` CR-015 and CR-016.

Before the update, these contradicted the rule in `docs/decisions/regulatory-perimeter.md` that no compliance score, grade or determination is published. The exceptions expire 2027-01-31 (grade) and 2027-02-15 (issuer text). #128 owns the module wording. The records gate in `legal-compliance.js:18` (no default issuer, dated records only) limits what renders, but the labels remain.

## 8. Coverage claims: Partial

- **Chains: stated.** The home page names the 5 chains scored by default and the 11 supported. The difference between "scored" and "supported" (`tier=all` scans every supported chain) is explained only in `api.md`.
- **Live-data share: denominator defined.** It is the summed weight of the pillars backed by real data (`methodology.md:49`).
- **"Across all chains":** the cohort is the chains read for that request. The row is registered with `test/score-boundaries.mjs` as evidence.
- **Gap: protocol list not on the home page.** Two pillars read a fixed protocol list: Aave V3, Spark, Compound V3 and Morpho Blue for loans, and Uniswap V3 for liquidity (`methodology.md:267`). The home page's "5 Chains scored" does not state this protocol cohort beside the score.
- **Gap: "11 chains supported".** No denominator or meaning is given on the home page.

## 9. Missing inputs: Met

- `methodology.md` §1.2 and §3.4: a missing signal scores a **neutral 50** and is labelled as estimated. A source outage returns `data_unavailable` (abstains) rather than scoring zero signals. "No history found" is kept apart from "lookup failed".
- No "risk-free", "zero risk", "no risk" or "all clear" wording was found in `index.html`, `pricing/index.html`, `api.md`, `dashboard/*.html` or `_data/*.yml`.
- **Note:** the hero stat "0 Invented numbers" is a factual claim with no register row. Its evidence is the neutral-default rule plus `test/facts.mjs`, and it should be registered under #540.

## 10. Data flow (#541): Not met

No #541 trust page exists. `/trust/` is the #820 status page, and it does not describe data flow. The only description is `privacy.md` §1 and §5, and it does not match the code:

| Component | In code (`wrangler.jsonc`, `worker/`) | In `privacy.md` |
|---|---|---|
| Storage | D1 `HEALTH_DB`; KV `PROFILE_CACHE`, `DEFI_CACHE`; no R2, queues or Durable Objects bound | "Cloudflare (Workers, KV, D1, Pages, Web3 gateways)". Lists Pages and Web3 gateways, which are not bindings of this Worker |
| AI | `env.AI` for the profiler, auditor, chatbot and score explanation | Profiler and "AI Auditor" only. The chatbot and score explanation are missing |
| Billing | `worker/lib/stripe.js` (`api.stripe.com`) | **Missing** |
| Sign-in | Google OAuth (`accounts.google.com`, `oauth2.googleapis.com`); email codes sent through the Gmail API (`gmail.googleapis.com`, `worker/lib/email.js`) | Google sign-in is mentioned in §1; neither Google role is listed as a processor in §5 |
| Data APIs | Etherscan family, DeFiLlama (`api.llama.fi`, `coins.llama.fi`), CoinGecko (public and pro), Moralis, Alchemy (when keys are set), Snapshot (`hub.snapshot.org`), public RPCs (publicnode, llamarpc, polygon-rpc) | "Etherscan, DeFiLlama, The Graph, CoinGecko". **The Graph** is not called by the Worker; it appears only in `worker/lib/deployment-evidence.js`'s allowlist. Moralis, Alchemy, Snapshot and the RPC providers are missing |

**Next action (maintainer, then owner).** Generate one processors data file from code. Have the owner attest it (§12). Render both the privacy policy and the #541 page from it, as #541's scope requires.

## 11. Retention: Partial

| Statement (`privacy.md` §6) | Configured behaviour | Verdict |
|---|---|---|
| Email codes and Google challenges expire after ten minutes; expired records are removed by scheduled cleanup | `auth-email.js` `WINDOW_MS = 10 min`; `auth-google.js` `TTL_SECONDS = 600`; the daily `17 3 * * *` `runRetentionPrune` deletes `auth_email_challenges`, `auth_email_throttles` and `auth_google_states` past expiry | **Matches** |
| Sign-in identities stay until erasure | Account erasure deletes `account_identities`, `sessions`, `wallet_connections`, `subscriptions`, alert tables and `tier_quotas` (`worker/index.js` ~2512) | **Matches** |
| Wallet health scores "stored for as long as it is relevant to the service" | `DATA_RETENTION_DAYS = "180"` (`wrangler.jsonc:94`) prunes `health_scores` and `intel_events` older than 180 days | **Vaguer than the configuration.** The production value needs owner verification |
| Cloudflare logs "typically deleted or anonymised within 30 days" | Cloudflare-side; not in this repository | **Owner** |
| Risk Profiler transcripts in KV with a 1-hour expiry; email kept until deletion is requested | `CHAT_KV_TTL_SECONDS = 3600`; the email goes to D1 `chatbot_leads` and is deleted only through the admin leads handler | **Partial.** `last_risk_profile` is also written to `chatbot_leads` beside the email and kept with it. §6 does not say so |

## 12. Processors: Not met

No processor statement carries a dated attestation. The closeout ledger (`docs/decisions/closeout-ledger-2026-12-14.md` step 4) still lists "#541 attest processors" as an owner action. Until it is done, every row below is **owner verification needed**:

| Processor (from code) | Purpose | In privacy list |
|---|---|---|
| Cloudflare (Workers, D1, KV, Workers AI) | Hosting, storage, AI inference | Yes (partly) |
| Stripe | Billing | No |
| Google | Sign-in (OAuth); sending sign-in email (Gmail API) | No |
| Etherscan family, DeFiLlama, CoinGecko | Chain and market data | Yes |
| Moralis, Alchemy | Chain data (when keys are configured) | No |
| Snapshot | Governance votes | No |
| Public RPC providers | Chain reads | No |
| The Graph | No call found in the Worker | Listed, **but not used** |

Whether the Moralis and Alchemy keys are set in production is an owner check (packet 06).

## 13. Incident contact: Not met / Owner

- **What the public pages show:**
  - a general admin mailbox for suspected degradation (`api.md:660`) and privacy questions (`privacy.md` §10);
  - a privacy mailbox on the account pages;
  - sales and enterprise mailboxes on pricing.
- **What `SECURITY.md` says:** use GitHub private vulnerability reporting. But `SECURITY.md` is excluded from the site, and the public pages may not link the repository (`test/claims.mjs`).
- **What is missing:** a record that the owner confirmed which mailbox receives incident or security reports, and that it is monitored. The closeout ledger step 4 ("choose the security contact") is still open.
- **Next action (owner):** choose the destination and record the attestation date. The #541 page then states it with "last reviewed".

## 14. "System Status soon": Met

- **What changed:** commit `2d186f6b` ("Footer: drop the 'System Status soon' promise until a status page exists (#541)") removed the entry. `_data/footer.yml` and `_includes/site-footer.html` no longer mention status. `api.md:660` says "There is no separate status page yet." Footer and API docs agree: neither promises one.
- **Watch item:** `/trust/` (#820) is now built with the title "Trust center and service status". It is `sitemap: false` and nothing links to it. If it is linked from the footer, `api.md:660` must change in the same commit (#541 acceptance), and its scope must be honest: today only the website row can show evidence (§15).

## 15. #820 status history: Not met

- **Current status only.** `/trust/` and `assets/js/pro/trust.js` show the current state per component. Only `site` gets evidence (from `/health`). `price_feeds`, `chain_reads`, `scoring`, `report_exports` and `issued_reports` always show "Unknown — no health evidence".
- **No history.** There is no incident or status-history section, data source or function. The "Corrections" section is explanatory text, and `correctionLink()` is not wired to any list.
- **Untestable distinction.** Separating current status from past incidents cannot be verified, because no past incidents are recorded or rendered.
- **The design exists.** The prototype `prototype/713/pass3/O24Incident.html` draws an incident timeline.
- **Acceptance boxes:** #820's boxes ("show an interruption and last verified time", "link a corrected public result", keyboard and mobile results) are unticked. Unit tests (`test/pro-product.mjs` #820 checks) cover `publicStatus`, `scoreDisplay` and `recoveryFor`, not a rendered history.

## 16. Recovery wording: Met on public pages

- **No restore claims.** No published non-prototype page claims backup, restore or disaster recovery. `docs/architecture/recovery.md` records only an offline rehearsal on a synthetic fixture (`scripts/restore-rehearsal.mjs`), which never touches a deployed database. No production restore is recorded, and none is claimed.
- **Client-side recovery copy.** `RECOVERY_STATES` (`assets/js/pro/trust.js`) says "Local drafts are still available on this device. Nothing was sent." and "Local exports still work." The local-export claim has a plan-matrix check (`test/pro-product.mjs` #817). The draft-retention claim has no direct test.
- **Prototype caveat.** `prototype/713/pass3/O24Incident.html` is public (with `noindex`) and shows "Recovery rehearsal RR-08 … Restored". The only prototype label is in its `<title>` ("#713 prototype"); there is none in the visible page. A visible "prototype, synthetic data" banner would remove any reading that a rehearsal took place. That banner is a #713 maintainer change.

## 17. #823 permitted-use documentation: Partial

- **What exists separates evidence from conclusions:**
  - [`wallet-score-naming.md`](../../../decisions/wallet-score-naming.md) and [`regulatory-perimeter.md`](../../../decisions/regulatory-perimeter.md) each say "not legal advice" and that they make "no finding that any regime applies".
  - The perimeter card lists regimes as "research candidates, none asserted to apply" and bans compliance scores and determinations.
  - `test/class-gate.mjs` bans "compliant", "certified" and "certify" in model cards.
- **#823's deliverables do not exist:**
  - no dated source-and-review matrix for the twelve control indicators;
  - no per-use jurisdiction, instrument, audience, reviewer role, decision date or renewal trigger;
  - none of the five policy fixtures (information-only research, prohibited automated credit decision, unanswered personal-advice request, expired assessment, blocked redistribution).
- **Blocked by owner inputs:** #544 (jurisdictions and customer types, legal review) and #545 (use claims).

## 18. Evidence options for #539 and #545 (no position taken)

The options themselves are in [`public-positioning.md`](../../../decisions/public-positioning.md) (A keep, B reposition, C staged) and [`wallet-score-naming.md`](../../../decisions/wallet-score-naming.md) (1 keep, 2 qualify, 3 rename), with packet 08 §8.3b. The table lists the evidence that would bear on the choice, who holds it, and what this audit adds.

| Evidence | Bears on | Held by | State | How to obtain |
|---|---|---|---|---|
| Legal review of "credit score", "FICO-style" and lending-use claims for an unvalidated rule-based index | #545 all options | Owner | Not obtained | Owner commissions or records accepted risk |
| Outcome validation of the wallet model | #545 options 1 and 2 (stronger use claims) | #248, #249 | None recorded | Validation work; the card stays "rule-based" until then |
| Search and referral traffic on "credit score" terms | #545 option 3 cost; #539 | Owner (analytics accounts) | Not measured | Owner export, aggregated |
| Integrator and badge dependence on the name and scale | #545 option 3 | #46, badge embeds | One request (#46) | Count embeds from logs (owner) |
| Published risk snapshot for a non-wallet subject | #539 option B or C trigger | #169, #183 | None | Engineering milestone |
| Discovery interviews by segment | #539 audience; #542 | Owner | Not run | `docs/discovery/` guide, after the owner's #542 decision |
| **Added by this audit:** count of live exceptions that a choice would retire | Both | Repository | 16 exception rows, 10 of them owned by #539, #540 or #545, expiring 2027-01-31 to 2027-03-31 (§1) | Already measured |
| **Added by this audit:** pages whose AI or compliance wording conflicts with any option | Both | Repository | Disclaimer "AI-driven" (§6); compliance grade (§7) | Already measured |

## 19. Regulatory review questions for #544 (no legal conclusions)

These are questions for the owner's counsel. None asserts that a regime applies. The base list is in [`regulatory-perimeter.md`](../../../decisions/regulatory-perimeter.md) and packet 07; Q6–Q10 are added from this audit's findings.

1. For the target jurisdictions and customer types (undecided), which of the candidate regimes does counsel consider relevant: FCRA definitions, EU AI Act Annex III 5(b), Consumer Credit Directive 2023/2225 Arts. 18–19, MiCA, UK RAO arts. 89A/89B?
2. Does selling a rule-based wallet number as a "credit score" or "FICO-style" score, with lending and underwriting use claims, raise issues under those regimes? Does that change if it is renamed (#545 option 3)?
3. Is wallet profiling of a natural person's address personal-data processing in the chosen jurisdictions, and with what basis?
4. What may a published control mapping (perimeter option C) say, and what wording turns evidence into a determination?
5. What review cadence and renewal trigger should a permitted-use record carry (#823)?
6. **New:** the disclaimer says all scores use "AI-driven analysis" (§6). Counsel should consider whether that wording, although inaccurate, affects how the product is characterised under AI-specific rules, and whether correcting it is advised before any other change.
7. **New:** the RWA module shows a "compliance grade", a "Compliance score" chart and "SEC-compliant" or "MiCA compliant" issuer text (§7). What exposure does showing these carry, and should they be withdrawn now rather than at exception expiry?
8. **New:** the processor list omits Stripe, Google, Moralis, Alchemy, Snapshot and RPC providers, and lists The Graph, which is not used (§10, §12). What must a processor disclosure contain for the chosen jurisdictions?
9. **New:** the profiler keeps `last_risk_profile` beside the lead's email until deletion (§11). Does that need its own disclosure or consent wording?
10. **New:** which mailbox and response commitment, if any, must an incident or security contact carry (§13)?

## 20. Claims lint run and retained findings

- **Command:** `node scripts/build-site.mjs && node scripts/claims-lint.mjs dist --today 2026-12-16 --json`
- **Result:** 309 files, 320 hits, 0 failing, 0 register problems, no unused rows.
- **Retained findings:** [`12-claims-lint-2026-12-16.json`](12-claims-lint-2026-12-16.json). Each hit carries the built file, line, class, text, context, register row and the **source file** it was built from.
- **Register cleanup.** The first run reported one unused row: `validation-status-negation`, which this pack added on 2026-12-15. `main` has since added `not-a-probability-negation` covering the same phrase on `assets/js/*.js` (`b0da20dd`). This pack removed its duplicate row, and the lint then reports no unused rows. `test/claims.mjs` passes 166/166.
- **Separate, older check.** `test/claims-register.mjs` is not in `test/run.mjs`, and it uses its own exact-count format. It still fails 2 of its 40 checks on this tree, as it does on `main`: 149 matches against 96 registered counts. It belongs to #540; it was not changed here.

## Owner actions surfaced (none taken)

| Ref | Decision or attestation | Blocks |
|---|---|---|
| R40 | Attest the processor list, with dates (§12) | #541 page; privacy accuracy |
| R41 | Choose and confirm the incident or security contact destination (§13) | #541 |
| R42 | Verify production `DATA_RETENTION_DAYS` and the Cloudflare log retention behind the 30-day statement (§11) | #541 retention section |
| R43 | Decide whether to withdraw the compliance-grade labels before their exceptions expire (§7, Q7), or leave it to #128 | #544, #128 |
| — | #539, #544 and #545 outcomes, already in the register as R-rows from packets 07 and 08; exceptions start expiring 2027-01-31 | #540 acceptance |

## Maintainer follow-ups (no owner decision needed)

1. ~~`disclaimer.md`: replace "AI-driven analysis"~~: done 2026-12-16 on this branch; it needs review before merge (§6).
2. `privacy.md` §5: correct the processor list from code (remove The Graph unless it is used; add the missing processors), pending R40.
3. Register: add a `model_version` field and a lint check (§2); add a row for "0 Invented numbers" (§9).
4. `/trust/`: an incident-history data source and section (#820); keep it unlinked until then, and change `api.md:660` in the same commit as any footer link.
5. `prototype/713/pass3/O24Incident.html`: a visible prototype and synthetic-data banner (§16).
