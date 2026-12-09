# Class readiness gate status

Status of the readiness gate (#186) for each class track, as held in the model registry. No class has a passed gate, so **no asset class receives a public overall rating**: every subject is withheld with `class_model_not_ready`, and assessed dimensions may still be shown. The wallet score and the legacy Protocol Safety Score are registered outside the gate and are not class ratings.

| Class | Track | Gate state | Version | Since | Overall ratings |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `native_crypto` | Native crypto assets (#187) | not_started | — | — | withheld (class_model_not_ready) |
| `protocol_token` | Protocol tokens (#188) | not_started | — | — | withheld (class_model_not_ready) |
| `stablecoin` | Stablecoins (#189) | not_started | — | — | withheld (class_model_not_ready) |
| `rwa` | Real-world assets (#190) | not_started | — | — | withheld (class_model_not_ready) |
| `derivative_position` | Derivative, LST, LP and bridged positions (#191) | not_started | — | — | withheld (class_model_not_ready) |
| `nft_collection` | NFT collections (#192) | not_started | — | — | withheld (class_model_not_ready) |

`test/class-gate.mjs` fails if this table and the registry state it describes disagree. Gate states: not_started, in_research, artifacts_incomplete, in_review, passed, suspended ([readiness-gate.md](readiness-gate.md)).
