# Language-model output inventory (#181)

Machine-readable source: `test/fixtures/ai-output-inventory.json`. `test/ai-narrative.mjs` keeps this list honest. It fails when:
- an `env.AI.run` call site is not listed;
- a client module that calls one of the endpoints is not listed;
- an open defect's recorded line no longer matches (fixed or moved).

When that happens, update the JSON and this page in the same change. Verified at main `8ef5c9a`. No model call was executed.

## Call sites
| Id | Handler | Route | Model-originated values shown to users | Rule |
|---|---|---|---|---|
| profile | `handleProfile` (`worker/handlers/profile.js`) | `POST /api/profile` | `riskProfile`, `recommendations[].riskLevel` | Relabel as narrative; no default on failure; not advice |
| audit | `handleAudit` (`worker/handlers/contract-review.js`) | `POST /api/audit` | `safetyScore` and three sub-scores (0–100) | Remove the numbers; keep findings, summary and tags as narrative; state truncation in the text |
| chatbot | `handleChatbotMessage` (`worker/handlers/chatbot.js`) | `POST /api/chatbot/message` | `finalReport.riskProfile`, `riskLevel`, and in the RWA chatbot `overallPortfolioScore` | Relabel the profile as narrative; remove the AI score; typed module inputs (#120) |
| explain | `handleScoreExplanation` (`worker/handlers/explain.js`) | `GET /api/score-explanation` | none (narrates persisted numbers) | Keep; add language-model id, prompt version, generated-at and input hash |

When the model's answer cannot be read, `profile` answers `502` and names no
profile, so the page keeps its rule-based text. `audit` answers without a score
and says that the contract was not reviewed. Neither is cached.

None of the four responses carries a prompt version today. The audit, profile and explain cache keys omit the language-model id and the prompt version.

## Client consumers
| File | Endpoint | What it renders |
|---|---|---|
| `assets/js/profiler.js` | profile | Summary and recommendations with their risk level, in a card that says an AI model wrote it. Sends the wallet address, the alignment score (out of 100) and the limit breaches, and nothing while the score is withheld |
| `assets/js/ai-auditor.js` | audit | `safetyScore` with a Low/Medium/High risk band, three sub-scores with bands, summary and tags, in the "AI Insights" box, only on a page with `data-audit`; none has one today |
| `assets/js/risk-chatbot.js` | chatbot | The conversation and the report of both AI advisors: the replies, the risk profile in the report heading, the summary, and recommendations with risk-level chips. The report says that a language model wrote it and that the levels are not DeFi Scoring ratings. Also the PDF of the AI Risk Advisor. A message carries the session id and the text, never an email address |
| `assets/js/rwa-chatbot.js` | chatbot | What the AI RWA Advisor adds: an "AI score" chip and a PDF with an "AI score" line. The first answer carries typed module results (score or the reason there is none) and the names and issuers of RWA tokens in a connected wallet, from `rwa-report-snapshot.js`: no wallet address and no amounts |
| `assets/js/dashboard-score.js` | explain | Explanation text under the score |

## Open defects (recorded by content; each must disappear when fixed)
| Id | Where | Acceptance it fails |
|---|---|---|
| audit_model_score | `worker/handlers/contract-review.js` | The prompt asks the model for `safetyScore` 0–100 |
| audit_cache_unversioned | `worker/handlers/contract-review.js` | The audit cache key omits model and prompt version (30-day TTL) |
| auditor_band_from_model | `assets/js/ai-auditor.js` | Bands are derived from a model number |
| rwa_chatbot_ai_score_chip | `assets/js/rwa-chatbot.js` | An "AI score" chip is rendered |
| explain_cache_no_llm_version | `worker/handlers/explain.js` | The cache key omits the language-model id and prompt version |

The fix replaces each handler's parse step with `generateNarrative` from `worker/lib/ai-narrative.js`, following `docs/models/ai-narrative-contract.md`. It needs #200 coordination, and #120 for the chatbot's typed inputs.
