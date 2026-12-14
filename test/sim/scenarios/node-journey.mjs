// Fixture for the #215 stage-2 journey (test/node-journey.mjs).
//
// One EVM-like chain whose finality comes from the source's finalized tag, one
// UTXO-like chain whose finality is a confirmation depth, and one chain with the
// EVM chain's network id but a different genesis (a node synced to the wrong
// network). Endpoints are #206 simulator endpoints; nothing leaves the process.
//
//   INC  incumbent third-party RPC, serving          (failure domain cloud-1)
//   OWN  designated-owner node, the candidate         (failure domain home-1)
//   SB   third-party standby                          (failure domain cloud-2)
//   W    owner node on the wrong genesis              (failure domain home-1)
//   U1/U2  two sources for the UTXO chain
//
// All values are fixture values: network ids in the 999999xxx test range,
// seeded hashes, no real addresses.
import { createChain } from "../chain.mjs";
import { createEndpoint } from "../endpoints.mjs";

export const HOLDER = "0x" + "c1".repeat(20);
export const PAYEE = "0x" + "d2".repeat(20);
export const EVM_NETWORK = "eip155:999999101";
export const FINALIZED_AT = 24;          // EVM chain: finalized tag after setup
export const UTXO_DEPTH = 3;             // UTXO chain: confirmations treated as final

export function journeyFixture() {
  const evm = createChain({ profile: "evm", seed: "journey-evm", networkId: EVM_NETWORK });
  evm.fund(HOLDER, 10n ** 18n).mint(HOLDER, 90_000n).advance(1);
  for (let i = 0; i < 29; i++) evm.transfer(HOLDER, PAYEE, BigInt(10 + (i % 7))).pay(HOLDER, PAYEE, BigInt(1000 + i)).advance(1);
  evm.finalize(FINALIZED_AT);

  // Same network id, different seed → different genesis: the "wrong chain" node.
  const wrong = createChain({ profile: "evm", seed: "journey-wrong-genesis", networkId: EVM_NETWORK });
  wrong.fund(HOLDER, 10n ** 18n).advance(30);
  wrong.finalize(FINALIZED_AT);

  const utxo = createChain({ profile: "utxo", seed: "journey-utxo", confirmations: UTXO_DEPTH });
  utxo.fund(PAYEE, 50_000n).advance(1);
  for (let i = 0; i < 11; i++) utxo.advance(1);

  const endpoints = {
    INC: createEndpoint(evm, { id: "INC", capabilities: { finalized_block: true } }),
    OWN: createEndpoint(evm, { id: "OWN", capabilities: { finalized_block: true } }),
    SB: createEndpoint(evm, { id: "SB", capabilities: { finalized_block: true } }),
    W: createEndpoint(wrong, { id: "W", capabilities: { finalized_block: true } }),
    U1: createEndpoint(utxo, { id: "U1", capabilities: { finalized_block: false } }),   // no native finalized tag
    U2: createEndpoint(utxo, { id: "U2", capabilities: { finalized_block: false } }),
  };
  return {
    evm, wrong, utxo, endpoints,
    expected: {
      evm: { networkId: evm.networkId, genesisHash: evm.genesisHash },
      utxo: { networkId: utxo.networkId, genesisHash: utxo.genesisHash },
      // What a misconfigured adapter on W would believe: its own identity.
      wrongSelf: { networkId: wrong.networkId, genesisHash: wrong.genesisHash },
    },
    domains: { INC: "cloud-1", OWN: "home-1", SB: "cloud-2", W: "home-1" },
  };
}
