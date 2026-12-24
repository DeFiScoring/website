## Unreleased — A job compares provider listings with the asset registry (#1506)

- The job asks each provider source for its listing, records what differs and
  keeps a run history. It is off, no source is registered, and it changes no
  mapping: new and dropped listings wait for a steward.
- A provider that fails or answers in part is never read as a delisting.
- Assets named by an open mapping conflict can be read as one list, so that a
  ranking can leave them out.
