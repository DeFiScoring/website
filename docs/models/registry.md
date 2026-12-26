# Model registry

Status: draft (#176). History: 2026-12-14, version uniqueness and format, role-only actors, live-legacy change guard, non-circular wallet parity, `/api/v1/models` handler module. 2026-12-23, routed; parameters withheld until a version has been active. Schema: [`migrations/0019_model_registry.sql`](../../migrations/0019_model_registry.sql) (slot requested on #200). Library: [`worker/lib/model-registry.js`](../../worker/lib/model-registry.js). Tests: [`test/model-registry.mjs`](../../test/model-registry.mjs).

## What a version is

A **model version** is an immutable parameter document bound to one **family**, one **class label** and the **subject types** it accepts. It produces exactly one quantity from the [quantity contract](../data-contracts/quantities.md).

| Field | Meaning |
| :--- | :--- |
| `version_id` | `<family_id>@<version>`. `version` is a semantic version for gated families; legacy families keep their labels (`2026.11`, `legacy`, `legacy-2026`, `browser-2026`; lowercase, digits, `.` and `-`) |
| `class_label` | Asset class, provisional until #110. `_wallet` and `_protocol` mark subject-level legacy models |
| `subject_types` | JSON array, a subset of the quantity's allowed subjects |
| `params_json` / `params_hash` | Canonical JSON (sorted keys, no whitespace) and its SHA-256 |
| `card_ref` | Path of the class model card (#186) |
| `author_role` / `reviewer_role` | Role names (`^[a-z][a-z0-9_]{0,47}$`), never personal names; not exposed publicly. The role vocabulary itself is #117 (S12) |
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
| One row per (family, version) | `UNIQUE (family_id, version)`; the library refuses first with `version_exists` |
| Version format | library: `bad_version` (semver for gated families, legacy label pattern otherwise) |
| A new version changes something | library: `duplicate_parameters` when the parameter hash equals another version of the same family and class. A live legacy family may repeat its document only with a different `code_revision` (legacy documents describe code). Synthetic outside-gate families are not checked |
| Actors are roles, reasons carry no contact details | library: `bad_role` for `actor_role`, `author_role`, `reviewer_role`; `reason_contains_contact` for an email or link in a transition reason (reasons are public), `reason_contains_credential` for a key or token, `reason_contains_internal_host` for an internal host name or IP address. A person's name cannot be recognised, so the reviewer checks for that. No DB CHECK yet |
| A later version of a live legacy family is a change | library: `change_control_required` (below). Schema: 0046, see below |

Allowed edges: `draft→shadow`, `draft→retired`, `shadow→canary`, `shadow→draft`, `shadow→retired`, `canary→active`, `canary→rolled_back`, `canary→retired`, `active→retired`, `active→rolled_back`. Legacy families (`outside_gate = 1`) may also go `draft→active`, for attribution only.

**Live legacy families** (`LIVE_LEGACY_FAMILIES`: `wallet-credit`, `wallet-health-legacy`, `protocol-safety`) may use `draft→active` only for their first registration. Once any version of the family and class has been active, a new version is a change (#185): `draft→active` is refused with `change_control_required`, and `draft→shadow`, `shadow→canary` and `canary→active` need the same records the 0025 trigger requires of a gated family (approved review; shadow run and canary plan; promotion row and no guardrail event). Before this guard, `wallet-credit@2027.01` reached active straight from draft after `2026.11` was retired (audit probe); the probe is now a test. Because `promote()` also requires the class-gate artifacts and `runShadow` needs an evaluator, a legacy family is in practice frozen until it has both. The library guard does not cover other outside-gate families (synthetic history fixtures use them).

Migration `0046_model_transition_guards.sql` refuses both cases at the database too. It recreates `model_transitions_valid_edge` so that legacy `draft→active` is allowed only when no other version of the family and class was ever active, and so that a rollback restore cannot reuse a stale rollback row (see change-control.md). `test/model-registry.mjs` shows the raw insert accepted without 0046 and refused with it.

## Lookup states

`resolveForEvaluation` returns `found`, `unknown_version`, `no_active_version`, `subject_mismatch` or `parameter_hash_mismatch`. Anything but `found` abstains, and each state maps to a #178 reason code (`subject_mismatch` → `subject_model_mismatch`, everything else → `class_model_not_ready`).

- **Class binding.** The class binding is checked whenever either side names a class. A subject with no class label, an empty one or another class gets `subject_mismatch` from a class-bound version, never `found`.
- **Integrity alert.** `parameter_hash_mismatch` is an integrity status (`INTEGRITY_LOOKUP_STATUSES`). The item is withheld as `class_model_not_ready`, and no evaluation is recorded under the edited parameters. `runPublicationJob` also returns `integrity_alerts: [{kind, subject_type, subject_id, version_id, withheld_as}]`, one per affected subject, so the job's caller can open an incident. The abstention vocabulary is unchanged.

## Today's models, registered for attribution

| Version | State | Notes |
| :--- | :--- | :--- |
| `wallet-credit@2026.11` | active | Parameter hash `c38944bfc3347b662b7fbda91893d0bfdb828e412a2976beb02436a0bf07e96e`. The document is a literal in the registry, not built from `score.js`. The in-code constants stay authoritative. |
| `wallet-health-legacy@legacy` | active | Legacy `POST /api/health-score` arithmetic; defect #173 (session 02) |
| `protocol-safety@legacy-2026` | active | 0–100, higher = safer, frozen by #180. #119 registers as a new version when it merges. |
| `rwa-asset-heuristic@browser-2026` | retired | Unpublished pending #121 |

### Wallet parity proof

`test/model-registry.mjs` compares three independent copies of the 2026.11 wallet document: a frozen literal in the test (weights 0.35 / 0.25 / 0.15 / 0.10 / 0.15 for loan reliability, portfolio health, liquidity provision, governance, account age; floors excellent 720, good 660, fair 580, poor 300; the hash above), the registry's literal, and `PILLAR_WEIGHTS` / `BANDS` / `SCORE_MODEL_VERSION` exported by `worker/lib/score.js` (imported read-only). It also checks that the registry module does not import `score.js`. A change on any side fails the suite. A deliberate wallet model change bumps `SCORE_MODEL_VERSION` (S04) and registers a new version through change control; it does not edit these literals. The same suite checks that `LEGACY_PROTOCOL_MODEL` in `worker/lib/legacy-additive.js` names the registered active protocol version, and that the composite weights stated in `worker/handlers/protocol-score.js` equal the registered ones.

## Public read model

`listModelsPublic` / `getModelPublic` produce the bodies for `GET /api/v1/models` and `GET /api/v1/models/{id}`: version, family, class, subject types, quantity, state, parameter hash, card reference, effective dates, legacy flag, and, on the detail view, the parameters and the transition history (roles and reasons, no names). An asset severity version also carries `abstention_contract` (#178): every reason a rating can be withheld for, the publication states and the absent label, with the contract version and hash. Legacy models carry none, because they withhold under their own rules.

`worker/handlers/v1/models.js` (`handleV1Models`) serves them in the `/api/v1` envelope, together with `GET /api/v1/models/{id}/transitions` and `GET /api/v1/models/changelog?family=<family_id>`. Unknown id: 404 `not_found`; malformed id: 400 `invalid_id`; no database: 503 `registry_unavailable` (no-store). It is routed through `V1_ROUTES` in `worker/handlers/v1/index.js`. The registry is empty in production until the owner registers the legacy models there, and until then the list answers `none-yet`. Payloads are pinned in `test/fixtures/models/v1-models-payloads.json` and scanned for emails, hosts, secrets, author/reviewer fields and code revisions.

Draft, shadow and canary versions are listed with their state and hash. Their parameter document is withheld (`params: null`, `params_withheld: "never_active"`) until the version has been active. Legacy models show theirs. Whether unreviewed versions should be hidden from the list altogether, or their documents published, is an owner decision; shadow **outputs** (evaluations, impact reports) are never served (see change-control.md).
