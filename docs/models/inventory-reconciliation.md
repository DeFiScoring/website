# Model inventory reconciliation

Status: draft for review · Contract `model-inventory` 1.0.0 · S21 (DFS-20261218-S21), issues #176, #523, #524.
Code: `worker/lib/model-inventory.js` · Suite: `test/model-inventory.mjs` · Browser scan: `scripts/browser-scorers.mjs`.

## What this is, and what it is not

This is **not a register**. A model's identity is declared in exactly two places:

| Source | Holds | Published? |
|---|---|---|
| `LEGACY_MODELS` in `worker/lib/model-registry.js` (D1 `model_versions` after registration) | the live legacy models and the retired browser RWA heuristic | the live three, yes |
| `docs/models/classes/*/params.draft.json`, `docs/models/classes/network/matrix.json` | the draft class models | no — drafts abstain until the #186 gate passes |

Everything else that names a model has to resolve to one of those two sources: the model cards, the #523 browser inventory, browser scale remaps, and the server remap. The suite reads all of them and fails when they disagree. It writes nothing and stores nothing. To change a model, use change control (`docs/models/change-control.md`); this suite only proves that the descriptions still match.

## Rules

- **R1** Every card under `docs/models/cards/` and `cards/legacy/` opens with `# Model card: <label> · <family>@<version>`. That family and version are declared by exactly one source, and the label of a class card is its parameter document's `class_label`. A family declared by two sources is refused (`family_declared_twice`).
- **R2** Every live legacy family has `docs/models/cards/legacy/<family>.md`.
- **R3** A legacy card's "Question and quantity" section names the registry quantity in backticks and states the registry scale.
- **R4** A browser `model` reference (`family` or `family@version`) resolves to a declared family and version. Free text is refused unless it says "not in effect".
- **R5** A scale remap that is not marked `unregistered` is authorised by a registry parameter document. Today that means only one thing: a pillar-weighted 0–100 composite mapped onto exactly that family's `params.scale`. A retired family authorises nothing.
- **R6** The server source named by an authorised remap applies the same base and span (`min + (x / 100) * (max − min)`).
- **R7** No unsupported transformation between scoring scales. `scaleMapAllowed()` refuses each of these:
  - a remap onto a scale the family does not declare (`scale_map_target_scale_mismatch`);
  - a remap from any source scale other than the 0–100 composite, including the inverse 300–850 → 0–100 (`scale_map_source_scale_unsupported`);
  - a remap onto a family with no declared scale, which is every draft class model (`scale_map_target_scale_undeclared`);
  - a remap with an unnamed model, an unknown model, the wrong version, or a retired model.

  So the 0–100 Protocol Safety Score can never be shown on the 300–850 wallet scale, and an asset `risk_severity` can never be shown as a wallet number.

## What the browser scan now sees (S21)

The #523 scan used to match only cut-off comparisons and `floor:` rows. It now also reports:

- **scale maps**: `base + (x / d) * span`, and the inverse `(score − base) / span` on a score-like identifier. The inverse pattern ignores non-score identifiers (chart radii, HHI points).
- **composites**: one expression that sums three or more `x * 0.nn` terms. A two-term blend is not a composite.

Both are listed in `docs/data-contracts/browser-scorers.json` under `scale_maps` and `composites`, and compared like the other sections: an unlisted site fails, a stale entry fails, and changed ranges or weights fail.

## Independent oracles

- The registered 0–100 → 300–850 remap is recomputed with exact integer (BigInt) half-up rounding, without importing `score.js`, and compared with the float literal that both `score.js` and `dashboard-score.js` apply:
  - on all 10,001 hundredths of 0–100, and on 161,051 registry-weighted pillar combinations: 0 differences;
  - during S21, a wider one-off run of 5,389,461 combinations also gave 0 differences.
- `bands.fractionOf` (300–850 → 0–1) is exact on every integer from 300 to 850 and round-trips. It clamps outside the scale.
- `defi-onchain.js`: the factor weights the module shows equal the weights its arithmetic applies. Neither weight set is the registered `wallet-credit` pillar set.

## Open findings (pinned; they may only go down)

| Finding | Count | Owner | Note |
|---|---|---|---|
| `draft_identity_incomplete` | 3 | risk research (#187, #191, #192) | `derivative-position-risk`, `native-crypto-risk` and `nft-collection-risk` leave quantity, direction and horizon null. They abstain (`class_model_not_ready`), so nothing is published on them. |
| `retired_model_in_browser` | 1 | #121 / #190 | `assets/js/rwa-grade-bands.js` labels the RWA pages from `rwa-asset-heuristic@browser-2026`, which `LEGACY_MODELS` registers as **retired**. Already recorded as `registered_retired` in the #523 inventory; listed here so the reconciliation cannot hide it. |
| `unregistered_scale_maps` | 1 | owner (decision below) | `assets/js/defi-onchain.js#preliminaryScore` |
| `unregistered_composites` | 1 | owner (decision below) | the same site |

## Decision card: `defi-onchain.js#preliminaryScore`

**What happens today (main `6e55342e`).** When `/api/wallet-score` fails, `dashboard.js` (`getWalletScore`) calls `DefiOnchain.preliminaryScore()`. That function:

- builds a 0–100 composite from public RPC reads, with one of two weight sets:
  - six factors, 25/15/20/15/15/10, when history is readable;
  - three factors, 45/25/30, otherwise;
- maps the composite onto 300–850 with `300 + composite/100 × 550`;
- labels the result with the wallet bands (`DefiBands.labelFor`) under a "Preliminary" notice.

None of those factors is a `wallet-credit` pillar, and neither weight set is `pillar_weights`. The result is two unregistered models wearing the registered model's scale and band names. Neither model has a version, a card, fixtures or validation.

**Option A: register it as its own family.** Steps:

- add a quantity row (it is not `wallet_creditworthiness`);
- add its own scale or an unscaled 0–100 composite, and its own non-wallet labels;
- add a card;
- add a `LEGACY_MODELS` entry with `target_state` chosen by the owner, through change control.

Cost: one more live model to govern and validate. The page keeps showing a number during outages.

**Option B: show no number when the backend is unreachable.** `getWalletScore` returns `unavailable` with reason `sources_unavailable`, a path the module already has, and the page says the score could not be computed. Afterwards, either remove the composite, or keep the factor reads as unscored evidence. Cost: no number during outages. Benefit: one wallet model only, and the pins fall to 0.

**Recommendation (engineering, not a product decision):** Option B. It is consistent with "Not scored" (#178) and with #173, which removed the second server model behind the same label for the same reason. Either option needs owner approval because it changes what users see. This PR changes no UI behaviour.

## Limitations

- The scan is lexical. A remap written as `lerp(300, 850, x)`, or weights read from a table, would not be seen. The cut-off scan has the same limit, and the inventory's stale-entry check only catches removal.
- R3 checks wording, not meaning. Whether a card's prose is correct stays with the card's reviewer.
- Draft class families have no scale, so R5/R7 refuse every remap onto them. That is intended until their parameter documents are measured and gated.
