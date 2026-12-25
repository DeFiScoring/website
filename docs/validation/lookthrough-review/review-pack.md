# Look-through review pack (#749)

**For two people who review separately.** The owner names them. AI sessions do not count as reviewers. Every name and amount below is invented.

You decide what each holding really is a claim on. Two people doing this apart from each other show where the mapping rules are unclear. It takes about 30 minutes.

## Rules

1. Work alone. Do not discuss your answers until both forms are handed in.
2. Do not open `test/fixtures/lookthrough-graph/portfolio.json`, `test/lookthrough-graph.mjs` or `docs/data-contracts/lookthrough-graph.md` first. They contain one possible answer.
3. Use only the facts below. If they do not settle something, say so on the form. "Unresolved" is a good answer when it is true.
4. Do not change a handed-in form. Send a second one with a note.

## The portfolio, at one moment

One holder. Prices are in US dollars at that moment.

| Holding | Quantity | Price of one |
|---|---|---|
| `ast_eth` | 2 | 2000 |
| `ast_wrapeth` | 1 | 2000 |
| `ast_vshare` | 1000 | 1.0512345 |
| `ast_eth`, posted as collateral | 1 | 2000 |
| `ast_usdc`, **owed** | 800 | 1 |
| `ast_weth_b` | 0.5 | 2000 |
| `ast_usdc` | 300 | 1 |
| `ast_xrep` | 120 | 1 |

## The facts

- **`ast_wrapeth`:** a contract holds 1 `ast_eth` for each unit in issue. Any holder can swap back at any time.
- **`ast_vshare`:** a vault share. The vault's own function says that one share converts to 1.0512345 `ast_usdc`. Leaving costs 0.1% of the amount paid out. The payout is rounded down to 2 decimals.
- **`ast_weth_b`:** a token on another network. A lockbox on the home network holds at least as much `ast_eth` as there are tokens. One operator runs the bridge.
- **`ast_usdc`:** the issuer's attestation names the custodian that holds its reserves.
- **`ast_xrep`:** the issuer says that each unit is backed by 1 `ast_usdc`. The latest reserve report confirms reserves for half of the units and does not mention the rest.
- **Shared services:** one price feed serves `ast_eth` and `ast_usdc`. One administrator can change the vault behind `ast_vshare`.

## The form

Copy [`mapping-form.csv`](mapping-form.csv) and fill in one row for each link you see. Use more than one row for a holding if you need to, and delete rows you do not use.

| Column | What to write |
|---|---|
| `from` | the holding |
| `to` | what it is a claim on, or who it depends on (`custodian`, `price_feed`, `bridge_operator`, `administrator`) |
| `kind` | `backing`, `conversion` or `bridge` if value sits behind the holding; `custody`, `oracle`, `bridge_operator` or `administrator` if it only depends on someone |
| `state` | `verified` if the facts settle it, `disputed` if they conflict |
| `rate` | units of `to` for one unit of `from`; empty for a dependency |
| `share` | the part of the holding that this link covers, from 0 to 1; empty means all of it |
| `fee_rate` | a fee as a fraction, such as 0.001; empty means none |
| `unresolved_value` | dollars of this holding that you cannot assign |
| `note` | why, in a few words |

Use a reviewer label such as `reviewer-1` in the file name, never your own name. This repository is public.

## Handing in

Give both files to the designated owner, who runs:

```bash
node scripts/validation/lookthrough-review.mjs reviewer-1.csv reviewer-2.csv
```

The script lists every difference. It averages nothing and picks no winner. It cannot tell who filled in a form, so it never records a review as independent. The owner does that, and then decides what each difference means for the rules.
