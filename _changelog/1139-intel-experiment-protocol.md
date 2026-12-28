## Unreleased — Internal intelligence: fine-tuning and adapter experiment protocol, design only (#1139)

- `tools/intel/experience/experiment-protocol.mjs` (contract `tools/intel/contracts/experiment-protocol.v1.json`)
  validates pre-registered experiment protocols. Each one covers rights-cleared training data, an
  evaluator-only held-out set kept disjoint from training, baselines, mandatory gates, compute
  budgets and rollback.
- `authorize()` refuses model acquisition, weight download, training, compute provisioning and
  spending unless the design and the specific action have owner approvals, from someone other than
  the author, bound to the protocol digest.
- One proposal is committed (`xp-adapter-pilot-1`) with zero budget and no approvals. Nothing is
  trained, downloaded, acquired or paid for, and nothing is deployed or published.
- An experiment names its frozen baselines, its compute estimate and eight stop conditions. It is refused without a qualified licence, frozen baselines or a stated estimate. Nothing has been run.
