## Unreleased — The model registry can be read at /api/v1/models (#1378)

- `GET /api/v1/models`, `/api/v1/models/{id}`, `/api/v1/models/{id}/transitions` and `/api/v1/models/changelog` are routed.
- A version that has never been active shows its state and parameter hash. Its parameters are withheld, so an unreviewed model is not published by listing it.
- A version restored by a rollback no longer shows an end date while it is active.
- The registry is empty in production until the owner registers the current models. Until then the list answers `none-yet`.
