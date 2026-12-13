// Scenario scripts for the #215 bring-your-own-node acceptance suite.
//
// All synthetic: seeded fixture chains with one token asset. They do not
// describe a customer wallet, a real network or a verified production
// incident. Each returns the chain plus the facts an outcome asserts against.
import { createChain, createClock } from "../chain.mjs";

export const HOLDERS = Object.freeze({
  A: "0x00000000000000000000000000000000000000a1",
  B: "0x00000000000000000000000000000000000000b2",
  C: "0x00000000000000000000000000000000000000c3",
});
const { A, B, C } = HOLDERS;

/**
 * Steady state to finalized block F = 8, head 12, with token activity on both
 * sides of the finalized pointer.
 */
export function steady(seed = "steady", { networkId, blockTime = 12, start = 1_700_000_000 } = {}) {
  const chain = createChain({ profile: "evm", seed, networkId, blockTime, clock: createClock(start) });
  chain.fund(A, 1000n).mint(A, 1_000_000n).advance(1);   // 1
  chain.transfer(A, B, 250_000n).advance(1);              // 2
  chain.pay(A, C, 25n).advance(2);                        // 3..4
  chain.transfer(B, C, 40_000n).advance(1);               // 5
  chain.mint(C, 5_000n).advance(2);                       // 6..7
  chain.transfer(A, C, 1_234n).advance(1);                // 8
  chain.burn(C, 500n).advance(2);                         // 9..10
  chain.transfer(C, B, 77n).advance(2);                   // 11..12
  chain.finalize(8);
  return { chain, finalized: 8, head: 12 };
}

/** Steady state, then a three-block reorganization above the finalized pointer. */
export function reorgAboveFinalized(chain) {
  // blocks 10..12 replaced: the burn moves out, a new transfer comes in
  return chain.reorg(3, [[{ type: "transfer", from: B, to: A, amount: 9n }], [], [{ type: "mint", to: B, amount: 3n }]]);
}

/** Advance a chain with hourly blocks so that endpoints stalled at `head` fall days behind. */
export function globalLag(seed = "lag") {
  const s = steady(seed, { blockTime: 3600 });
  return { ...s, lagBlocks: 72 }; // 72 hourly blocks = 3 days behind once advanced
}

/** Two unrelated chains (different network ids) for the revocation outcome. */
export function twoChains() {
  return {
    x: steady("chain-x", { networkId: "eip155:31337" }),
    y: steady("chain-y", { networkId: "eip155:31338" }),
  };
}
