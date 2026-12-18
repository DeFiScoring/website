## Unreleased — Methodology board and addressable recovery states (#741, #1060)

Research prototype only, on simulated data. Nothing here is product code,
and design completion is not proof that a feature works.

- New responsive board `pass3/T26Methods` for U197, model methodology. Below
  900 px the model index and the card are separate views. At 1440 they sit
  side by side. Every entry shows its version and effective date. Cards give
  the scale and its direction, inputs, exclusions, abstention, a formula with
  a text equivalent, and what changed. Draft classes say their rating is
  withheld, a retired version links to its replacement, and an unscored class
  is listed as excluded exposure, never dropped from a total. It follows
  S38's prompt 4 and the generated hub from #1016.
- `pass3/T26Phone`'s 404, offline, 403, quota, degraded, recovered, report
  and policy states now open with `?scenario=`.
- U197 moves from Partial to designed on phone and desktop: 133 of 203
  checks, up from 132. Coverage3, the coverage map, the pass 3 hub and the
  README are updated.
- New browser check `test/prototype-713-t26.cjs` (38/38 in emulation),
  added as a tests.yml step.
