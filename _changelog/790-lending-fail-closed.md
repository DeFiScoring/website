## Unreleased — Lending pilot: closes what a second reading found (#790, #712, #789, #832)

- A chain follower that is opened again no longer undoes a block it knew was
  final. The final height is saved with its checkpoint.
- Collateral with a zero threshold no longer makes a healthy position read as 0.
- A reserve threshold outside 0 to 100% withholds the reserve.
- Two records that contradict each other enable nothing, whatever their order:
  gates, owner decisions, networks, markets, deployments and pool hooks.
- The pilot decision reads "go" only when every line has a reviewer and
  evidence, and the signature has a real date that is not in the future.
- One failing effect no longer loses the rest of its queue batch, and blocks can
  be marked final by hash as well as height.
- New: whether a replayed Aave V3.0 position could be liquidated, and how much.
- Offline and synthetic. No network, source or deployment is enabled.
