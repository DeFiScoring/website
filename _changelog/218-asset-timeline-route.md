## Unreleased — Asset timeline served by the read API (#218)

- `GET /api/v1/assets/{id}/timeline` gives an asset's dated history: ratings,
  band and model changes, corrections, review measures and registry events.
- A rating moved by a new model version is told apart from one moved by its
  inputs. If the cause was not recorded, the entry says so.
- A day the asset was left out of the ratings is a gap, not a flat line.
- The history names bands and never scores. If a record cannot be read, no
  history is given.
- The asset page shows it in live mode, which is still off.
