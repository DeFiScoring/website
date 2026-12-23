// Wallet addresses stay out of Worker logs. A log line names a wallet by a
// short reference instead: the same wallet always gives the same reference,
// so lines can still be matched up. The reference is an unsalted hash of a
// public address, so it hides the address from someone reading the log but
// is not anonymous to someone who already knows the address.
import { opaqueRef } from "./pi-hash.js";

const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;

export function walletRef(wallet) {
  return opaqueRef("wal", String(wallet ?? "").toLowerCase());
}

// For text the code does not control, such as an exception message that may
// echo a query value or an RPC URL.
export function redactAddresses(text) {
  return String(text ?? "").replace(ADDRESS, (a) => walletRef(a));
}
