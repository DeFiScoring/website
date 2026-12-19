# Decision record: toolchain for offline model research (#530)

Status: accepted (2026-12-19, designated owner). Proposed 2026-12-14.

**Decision:** option (A), JavaScript only, in the repository. Options (B) and (C) are deferred with the trigger stated below; compiled kernels stay deferred. Python is not admitted to CI, workflows or any request path. `scripts/refresh_scores.py` is rewritten in JavaScript as `scripts/refresh-scores.mjs`.

**Revisit when:** an estimator is needed that has no verified JavaScript reference. Reopening is a new dated record.

## Question

Should offline model research use:
- JavaScript only, in the repository;
- a pinned Python environment;
- JavaScript, with Python as a cross-check?

And how is the chosen toolchain reproduced? Heavy-run placement is out of scope (owner decision on compute outside Cloudflare, #528 / #202).

## Spike (synthetic only)

**One command:** `node validation/spikes/toolchain/compare.mjs`, which runs offline.
- It reproduces the JavaScript figures, and `test/validation-toolchain-spike.mjs` pins them.
- It reads the recorded Python figures from `py-results.json`.
- To rerun the Python side instead, set `SPIKE_PYTHON=<venv>/bin/python` after installing from `validation/spikes/toolchain/requirements.lock`, using `--require-hashes --no-deps`.

**Estimator:** the first volatility estimator required by the class research, GARCH(1,1) with Gaussian QMLE (#511, #177). The spike also computes the sample standard deviation and the historical 99% VaR.

**Fixture:**
- 2000 synthetic returns with planted ω = 2e−6, α = 0.08, β = 0.90, seed 101.
- A five-value series whose sample sd is √0.00037 = 0.0192353840616713, checkable by hand.

| Figure | JavaScript (Node 22, `scripts/validation/tail-risk.mjs`) | Python 3.13 (numpy 2.1.3, arch 7.2.0) | Relative difference |
| :--- | :--- | :--- | :--- |
| Hand-checked sample sd | 0.019235384061671346 | 0.019235384061671346 | 0 |
| Sample sd, 2000 returns | 0.009621840931151909 | 0.009621840931151905 | 3.6e−16 |
| Historical 99% VaR | 0.0251068689214733 | 0.0251068689214733 | 0 |
| GARCH ω | 2.2615e−6 | 2.2612e−6 | 1.6e−4 |
| GARCH α | 0.079582 | 0.079617 | 4.4e−4 |
| GARCH β | 0.897105 | 0.897074 | 3.5e−5 |
| Persistence α + β | 0.976687 | 0.976691 | 4.0e−6 |
| Next-day σ | 0.0093145 | 0.0093146 | 1.6e−5 |
| −log-likelihood | −6529.1097 | −6529.1076 | 0.0021 (absolute) |

The GARCH differences come from two sources:
- **Variance initialisation.** JavaScript uses mean r². arch uses a backcast.
- **Optimiser.** JavaScript uses Nelder–Mead. arch uses SLSQP.

Agreement tolerance is to be set after baseline measurement. This record states only the observed differences.

**Running cost**, measured in the same container:

| | JavaScript | Python |
| :--- | :--- | :--- |
| GARCH fit time | about 13–19 ms | about 13 ms |
| Process peak RSS | about 50 MB (test process) | about 143 MB |

**Lines maintained**

| | JavaScript | Python |
| :--- | :--- | :--- |
| Estimator code | About 58 lines: optimiser 28, filter and transform 14, fit 16 | 37 non-blank lines of script |
| Dependencies | None beyond the repository | 15 packages pinned with hashes (lockfile) |

**Dependency licences** (Python side, from package metadata):
- arch: University of Illinois/NCSA.
- numpy, scipy, pandas, statsmodels, python-dateutil, patsy, wrapt: BSD variants.
- formulaic, interface_meta, narwhals, pytz: MIT.
- packaging: Apache-2.0 or BSD-2-Clause.
- tzdata: Apache-2.0.
- typing_extensions: PSF-2.0.

Whether these licences suit the product is an explicit review dependency. This record does not settle it.

**Reproducibility findings**
- Installing `arch` with no pins resolved an incompatible pandas, and the import failed. It worked only once pandas was pinned at 2.2.3.
- The resolver selected a development pre-release of a transitive dependency (`wrapt==2.6.0.dev1`).
- Hashes in the lockfile are per wheel for CPython 3.13 on linux x86_64. Another platform needs its own hashes.

These are the drift risks #530 describes. Admitting Python would therefore require a lockfile installed with `--require-hashes` on a pinned interpreter.

## Options

**(A) JavaScript only, in the repository.** Proposed for adoption.
- It is one toolchain, already pinned (`.node-version`, `package-lock.json`), and it runs in CI with no new job.
- On this estimator it matches the reference library to the figures above.
- Cost: each estimator is implemented and verified here, with a planted-parameter fixture as in #511.

**(B) Pinned Python for research only.** Proposed outcome: deferred.
- Outputs would enter only through the offline run manifest (#529) and never run in the Worker.
- It would bring 15 dependencies and the drift risks recorded above.
- It is worth admitting only when an estimator is needed that has no verified JavaScript reference.

**(C) JavaScript with a Python cross-check in CI.** Proposed outcome: deferred.
- Today the cross-check runs by hand from the lockfile, as recorded here.
- A CI job would need the lockfile install, an offline run and an extension of `test/toolchain.mjs`. The same trigger as (B) applies.

**Compiled kernels** (Rust, Numba): deferred until a profile of a real run shows the need. No run comes near that need: the fits above take milliseconds per asset.

## Existing Python scripts (settled by the decision)

- **`scripts/refresh_scores.py`** imported an unpinned `yaml`. Under (A) it is rewritten in JavaScript as `scripts/refresh-scores.mjs` (same inputs, same `_data/scores.yml` fields, `js-yaml` from `package-lock.json`), and the Python file is removed.
- **`scripts/research-fixtures.py`** uses the standard library only, so it has nothing to pin. It stays a local helper and is never run in CI or a request path.

## What the test enforces now

`test/validation-toolchain-spike.mjs`:
- The JavaScript figures reproduce exactly, and the hand-checked value agrees.
- The lockfile checker refuses an unpinned entry and an entry without a hash.
- No Python appears under `worker/` or functions, or in `wrangler.jsonc`. No workflow installs Python.
- This record keeps the status `proposed` and covers each option.

**No accuracy claim.** This record makes no claim that either toolchain yields more accurate risk estimates.
