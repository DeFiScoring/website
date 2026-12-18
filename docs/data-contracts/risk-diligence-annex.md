# Institutional diligence annex (S8 #808)

`worker/lib/risk/diligence-annex.js`:
- `ASSET_KINDS` lists the typed attributes for native assets, stablecoins, wrapped claims, lending receipts, tokenized real-world claims and governance tokens. Every fact needs a subject, source, observed and effective dates, restriction, reviewer, verification state and recheck date.
- `buildAnnex` keeps missing and conflicting attributes explicit. It rejects text that implies enforceability, bankruptcy remoteness, investor protection, legal immunity or accounting treatment unless a reviewed legal statement backs it. It suppresses unreviewed jurisdictional interpretations and rule mappings past their recheck date. Restricted raw material is replaced by a stated limitation.
- The model inventory distinguishes deterministic reconciliation, statistical models and AI explanations. Each entry needs a version, validation state, approved use and owner.
- `renderPdfModel` and `renderPackage` render the same annex, and both carry `supersedes`. `exportParity` compares them cell by cell: header, `supersedes`, page count, every attribute row and every model-inventory cell.
- A required fact field that is `null` or empty counts as missing, and `observed_at`, `effective_at` and `recheck_at` must be parseable dates. The legal-implication check reads every string in a fact value, including nested ones.
- `present` rejects a superseded revision shown as current. `externalUse` stays disabled until scope review, source rights, intended-use review and an independent sign-off have all passed. `buildReport` works without the annex and never changes the core: `core_digest` is the same with or without it. An annex that would overwrite a core field, is dated after the report's `as_of`, or covers a subject outside the report's `subjects` is withheld with `annex_reason`.

Prototype: `prototype/risk-pro/annex.html`.
