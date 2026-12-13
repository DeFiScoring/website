# Model registry

Status: draft (#176). Schema: [`migrations/0019_model_registry.sql`](../../migrations/0019_model_registry.sql) (slot requested on #200). Library: [`worker/lib/model-registry.js`](../../worker/lib/model-registry.js). Tests: [`test/model-registry.mjs`](../../test/model-registry.mjs).

## What a version is

A **model version** is an immutable parameter document bound to one **family**, one **class label** and the **subject types** it accepts. It produces exactly one quantity from the [quantity contract](../data-contracts/quantities.md).

| Field | Meaning |
| :--- | :--- |
| `version_id` | `<family_id>@<version>` |
| `class_label` | Asset class, provisional until #110. `_wallet` and `_protocol` mark subject-level legacy models |
| `subject_types` | JSON array, a subset of the quantity's allowed subjects |
| `params_json` / `params_hash` | Canonical JSON (sorted keys, no whitespace) and its SHA-256 |
| `card_ref` | Path of the class model card (#186) |
| `author_role` / `reviewer_role` | Roles, never personal names; not exposed publicly |
| `state` | `draft`, `shadow`, `canary`, `active`, `retired` or `rolled_back` |

A gated risk-severity version's parameter document must carry: `direction: "higher_is_more_risk"`, `horizon`, `severity_scale`, `bands` (valid per #178), `hysteresis`, `dimensions.required`, `aggregation`, and every onboarding key. A `null` onboarding value means "not set". It is allowed at registration and makes the class `class_model_not_ready` at publication.

## Invariants and where they are enforced

| Invariant | Enforced by |
| :--- | :--- |
| At most one `active` version per (family, class) | partial unique index `model_versions_one_active` |
| Parameters are immutable after registration | trigger `model_versions_params_immutable` |
| Versions are never deleted | trigger `model_versions_no_delete` |
| Versions are registered as `draft` | trigger `model_versions_insert_as_draft` |
| State changes only through a transition row | trigger `model_versions_state_follows_transition` |
| Transitions start from the current state along an allowed edge | trigger `model_transitions_valid_edge` |
| Transitions are append-only | triggers `model_transitions_no_update`, `model_transitions_no_delete` |
| Promotion to `canary`/`active` of a gated family needs a passed readiness gate | library (`transition(…, { gate })`), gate from #186 |
| Edited parameters are detected at evaluation | `resolveForEvaluation` recomputes the hash → `parameter_hash_mismatch` |

Allowed edges: `draft→shadow`, `draft→retired`, `shadow→canary`, `shadow→draft`, `shadow→retired`, `canary→active`, `canary→rolled_back`, `canary→retired`, `active→retired`, `active→rolled_back`. Legacy families (`outside_gate = 1`) may also go `draft→active`, for attribution only.

## Lookup states

`resolveForEvaluation` returns `found`, `unknown_version`, `no_active_version`, `subject_mismatch` or `parameter_hash_mismatch`. Anything but `found` abstains, and each state maps to a #178 reason code (`subject_mismatch` → `subject_model_mismatch`, everything else → `class_model_not_ready`).

## Today's models, registered for attribution

| Version | State | Notes |
| :--- | :--- | :--- |
| `wallet-credit@2026.11` | active | Parameters are pinned by test to `PILLAR_WEIGHTS` and `BANDS`. The in-code constants stay authoritative until parity is proven. |
| `wallet-health-legacy@legacy` | active | Legacy `POST /api/health-score` arithmetic; defect #173 (session 02) |
| `protocol-safety@legacy-2026` | active | 0–100, higher = safer, frozen by #180. #119 registers as a new version when it merges. |
| `rwa-asset-heuristic@browser-2026` | retired | Unpublished pending #121 |

## Public read model

`listModelsPublic` / `getModelPublic` produce the bodies for `GET /api/v1/models` and `GET /api/v1/models/{id}`: version, family, class, subject types, quantity, state, parameter hash, card reference, effective dates, legacy flag, and, on the detail view, the parameters and the transition history (roles and reasons, no names). Wiring the routes into `worker/index.js` is coordinated on #200.
