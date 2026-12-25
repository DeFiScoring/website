# Independent oracle for network profiles

Issue: #514. Card: [`network-profile.md`](cards/network-profile.md). Same method and limits as [`oracles.md`](oracles.md): `scripts/oracle/network_oracle.py` is a second implementation, written from the definitions on this page and not from the JavaScript. `test/network-oracle.mjs` runs both on the same cases.

It is implementation evidence. It is not validation against outcomes, sets no threshold and rates no network. All cases are synthetic.

The oracle takes the factor list, the applicability and the required flags from `docs/models/classes/network/matrix.json`, the committed matrix, not from the library.

## Definitions

**Usable observation.** It has a source, a readable date not after `as_of`, and a stated value. If it names a network, that is this network. If the matrix lists `values` for the factor, the value is one of them.

**Stated value.** Not null, not blank, not the text `unknown`, `null`, `undefined`, `nan`, `infinity`, `-infinity`, `n/a`, `na`, `not available`, `not known`, `not stated`, `not disclosed`, `undisclosed`, `unavailable`, `tbd`, `pending`, `?` or a lone dash (`-`, `--`, `–`, `—`) in any case, not below zero, not infinite, and not an empty object or list. Every part of an object or list follows the same rule, except that an inner list may be empty.

**What a source says.** All its usable observations at its own latest date. An older observation of the same source is replaced.

**Equal values.** Two values are equal when they are the same JSON value. The order of keys never matters, at any depth. The order of a list does.

**Factor state** (`evaluateNetwork`), first match wins:

| Condition | State |
|---|---|
| The factor does not apply to the mechanism | `not_applicable` |
| No usable observation | `insufficient` |
| The sources' statements hold more than one distinct value. One source giving two values for one date counts | `conflicting` |
| `consensus_mechanism` states another mechanism than the network's classification | `conflicting` |
| The newest statement is older than `max_age_days`, exactly the limit being allowed | `stale` |
| The factor needs first-party data and no statement is first-party | `later_first_party` |
| Otherwise | `assessed` |

**Dimension state.** The worst state of its applicable required factors, or of all its applicable factors when none is required. `not_applicable` when no factor applies. Worst first: `conflicting`, `insufficient`, `stale`, `later_first_party`, `assessed`.

**Profile.** Withheld when `max_age_days` is unset, the mechanism is unknown, the parent of a network that settles elsewhere is unknown, or a dimension with an applicable required factor is `conflicting`, `insufficient` or `stale`. Otherwise `dimensions_only`.

**Inheritance** (`inheritNetworkDependency`). Walk from the deployment's network to its parent while the mechanism is `settles_elsewhere`. The walk stops at the first of:

1. a network already visited: `unresolved_loop`;
2. more than `max_depth` networks: `unresolved_depth`;
3. a missing or withheld profile, or a profile of another network: `insufficient`.

A walk that ends gives the worst state over every dimension with an applicable required factor, of every network on the path.

**Order.** No result depends on the order of the observations.
