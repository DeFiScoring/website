## Unreleased — Evidence keeps its licence, and validation tools stop calling unclear results stable (#1789, #196, #748, #828)

- The same bytes delivered first under an open licence and then under a
  restricted one are refused. They used to stay marked as open.
- The rank stability check compares every pair of supply choices, and an asset
  that loses its rank under one of them makes the order unstable.
- A lending episode with no readable debt is left out with a reason. It used to
  pass the minimum debt and could count as a case without an event.
