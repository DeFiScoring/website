# Who answers when an index read fails

**Status: open. Nothing here is approved.** Decision for the owner, on
[#1717](https://github.com/DeFiScoring/website/issues/1717) and
[#1715](https://github.com/DeFiScoring/website/issues/1715).

## The question

A node answers questions about blocks, contracts, balances and events. It has no
index of addresses. It cannot list the tokens of a wallet, its transfers or its
first transaction, however many nodes there are. Those reads come from a
provider.

Alchemy leaves with [#1753](https://github.com/DeFiScoring/website/pull/1753).
After that:

| Read | First source | Second source in the present code | Second source in the chain reader |
|---|---|---|---|
| Tokens of an address | Moralis | Etherscan: tokens found in the transfer history, then one balance read each | None |
| First transaction | Etherscan | **None.** Until #1753 an Alchemy call fills this in | None |
| Transfer history | Etherscan | None | None: no adapter gives it |

Two results of this:

- **Wallet age gets less certain.** Where the plan of the Etherscan key leaves a
  chain out, nothing else can give the first transaction. The age on that chain
  is then unknown. It is never shown as a new wallet.
- **The chain reader cannot serve these reads.** A routing revision needs two
  endpoints (`no_fallback`). That rule is right for reads that two nodes can
  answer. It was not written with a single index in mind.

## Options

| | Option | What it takes | What it costs |
|---|---|---|---|
| A | **One source, and "unknown" when it fails.** Index reads stay on the present path. They never go through the chain reader | Your word. No code | No protection against an outage of the provider |
| B | A second provider with its own index | Somebody reads its terms (#195), checks its answers against the first one, and sets a key | A contract, and money |
| C | An index of our own, built from the events of an own node | An own node with all events since the first block, a store and a job | The most work. It finds token transfers, not plain payments |
| D | Allow a routing revision with one endpoint for index reads | A change of the rule, and a way to name the exception | It hides that there is no second source behind a system that promises one |

**Recommended: A now, B only if outages of the provider turn out to hurt.** D is
not recommended.

## What an own node can check, without replacing the index

These use plain calls, so any admitted node can do them.

| Check | What it proves | What it does not prove |
|---|---|---|
| Read `balanceOf` for every token on the list, at one block | The amounts | That the list is complete |
| Search the history of the nonce for the first change. The nonce only goes up, so about 25 reads are enough. Needs a node that keeps old state | The block of the first transaction the address **sent**. The wallet is at least that old | The first transaction it **received**, which can be older |

Neither is built. If the answer is A, both can still be used later to check the
provider. A difference must then lead to "unknown", not to a choice between the
two.

## Rules that hold under every option

- A failed index read is unknown. It is never an empty wallet, a new wallet or a
  balance of zero.
- An answer names its provider. A provider that gives no block gets no block.
- A second source counts only after its answers were compared with the first on
  real addresses by somebody who did not build it. Test data is not enough.
- Alchemy does not come back because of an older text on #1717.

## Your answer

Reply with one letter on #1717, or here in the chat:

- **A**: one source, unknown when it fails.
- **B**: name the provider, and who reads its terms.
- **C**: only after an own node is in operation (#214).
