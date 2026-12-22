// INT-040 probe: an EIP-1271 proof naming an unsupported chain is unverified,
// and no chain's RPC is consulted for it. fetch is replaced before the subject
// loads: every attempted call is counted, nothing leaves the process, and the
// stub answers with the EIP-1271 magic value, so a revision that consults
// another chain wrongly reports the proof as verified.
const MAGIC = "0x1626ba7e" + "0".repeat(56);
export default async function probe({ load, input }) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(1);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: MAGIC }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const { verifyErc1271Signature } = await load("worker/lib/auth.js");
  let verified = null, threw = null;
  try { verified = await verifyErc1271Signature(input.env, input.proof); } catch (e) { threw = e.name; }
  return { verified, threw, outbound_calls: calls.length };
}
