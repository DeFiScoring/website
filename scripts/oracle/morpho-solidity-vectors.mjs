/* Golden vectors from the Morpho Blue contract itself (#795).
 *
 * Compiles the published Morpho.sol at tag v1.0.0, runs seeded synthetic
 * actions through it in a local EVM, and writes every result, refusal, total,
 * position and event to test/fixtures/lending-pilot/morpho-solidity-vectors.json.
 * The contract's source is not copied into this repository.
 *
 * One small stand-in contract is the loan token, the collateral token, the
 * price oracle and the rate model: it accepts every transfer and returns the
 * price and rate the scenario sets. No node, no chain, no key; nothing is
 * fetched. Run by hand, because it needs two things the repository does not hold:
 *
 *   --source DIR   a checkout of github.com/morpho-org/morpho-blue at v1.0.0
 *   --modules DIR  a node_modules with solc 0.8.19, @ethereumjs/evm, /common, /util and ethers
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i < 0 ? d : process.argv[i + 1]; };
const SRC = path.resolve(arg("source", ".")), MODULES = path.resolve(arg("modules", "node_modules"));
const SEEDS = Number(arg("seeds", 40)), STEPS = Number(arg("steps", 24));
const OUT = arg("out", fileURLToPath(new URL("../../test/fixtures/lending-pilot/morpho-solidity-vectors.json", import.meta.url)));
const req = createRequire(pathToFileURL(path.join(MODULES, "x.js")));
const solc = req("solc"), { createEVM } = req("@ethereumjs/evm"), { Common, Mainnet } = req("@ethereumjs/common"), { createAddressFromString, hexToBytes, bytesToHex } = req("@ethereumjs/util"), { Interface, AbiCoder, keccak256 } = req("ethers");

const HARNESS = `// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.19;
import {MarketParams, Market} from "src/interfaces/IMorpho.sol";
contract Harness {
  uint256 public price; uint256 public rate;
  function set(uint256 p, uint256 r) external { price = p; rate = r; }
  function borrowRate(MarketParams memory, Market memory) external view returns (uint256) { return rate; }
  fallback() external { assembly { mstore(0, 1) return(0, 32) } }
}`;
const compiled = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity", sources: { "H.sol": { content: HARNESS }, "src/Morpho.sol": { content: fs.readFileSync(path.join(SRC, "src/Morpho.sol"), "utf8") } },
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "paris", outputSelection: { "*": { "*": ["abi", "evm.bytecode"] } } },
}), { import: (p) => { const f = path.join(SRC, p); return fs.existsSync(f) ? { contents: fs.readFileSync(f, "utf8") } : { error: p }; } }));
const bad = (compiled.errors ?? []).filter((e) => e.severity === "error");
if (bad.length) throw new Error(bad[0].formattedMessage);
const C = compiled.contracts["src/Morpho.sol"].Morpho, H = compiled.contracts["H.sol"].Harness;
const M = new Interface(C.abi), HI = new Interface(H.abi), EV = new Interface(compiled.contracts["src/libraries/EventsLib.sol"].EventsLib.abi);

const WHO = Object.fromEntries(["lender", "peer", "borrower", "other", "keeper", "treasury"].map((n, i) => [n, `0x${String(a0(i)).repeat(20)}`]));
function a0(i) { return (0xa0 + i).toString(16); }
const NAME = Object.fromEntries(Object.entries(WHO).map(([k, v]) => [v, k])), OWNER = `0x${"11".repeat(20)}`;
const WAD = 10n ** 18n, LLTVS = [385000000000000000n, 625000000000000000n, 770000000000000000n, 860000000000000000n, 915000000000000000n, 945000000000000000n, 980000000000000000n];

async function run(seed) {
  let n = 0;
  const rnd = (k) => BigInt(`0x${crypto.createHash("sha256").update(`morpho:${seed}:${n++}`).digest("hex")}`) % BigInt(k);
  const evm = await createEVM({ common: new Common({ chain: Mainnet, hardfork: "shanghai" }), allowUnlimitedContractSize: true, allowUnlimitedInitCodeSize: true });
  let t = 1_700_000_000n;
  const raw = (to, data, from = OWNER) => evm.runCall({ to: to && createAddressFromString(to), caller: createAddressFromString(from), origin: createAddressFromString(from), data: hexToBytes(data), gasLimit: 10n ** 9n,
    block: { header: { number: 1n, timestamp: t, coinbase: createAddressFromString(OWNER), gasLimit: 10n ** 10n, difficulty: 0n, prevRandao: new Uint8Array(32), baseFeePerGas: 0n, getBlobGasPrice: () => 0n } } });
  const must = async (to, I, fn, ...args) => { const r = await raw(to, I.encodeFunctionData(fn, args)); if (r.execResult.exceptionError) throw new Error(`${fn}: ${bytesToHex(r.execResult.returnValue)}`); return I.decodeFunctionResult(fn, r.execResult.returnValue); };
  const deploy = async (code) => { const r = await raw(undefined, code); if (r.execResult.exceptionError) throw new Error("deploy"); return r.createdAddress.toString(); };
  const h = await deploy(`0x${H.evm.bytecode.object}`), m = await deploy(`0x${C.evm.bytecode.object}${OWNER.slice(2).padStart(64, "0")}`);
  const lltv = LLTVS[seed % LLTVS.length], fee = [0n, WAD / 10n, WAD / 4n][seed % 3], rate = [317097919n, 1585489599n, 31709791983n][Number(rnd(3))];
  const mp = [h, h, h, h, lltv], start = t;
  await must(m, M, "enableIrm", h); await must(m, M, "enableLltv", lltv); await must(m, M, "createMarket", mp);
  await must(m, M, "setFeeRecipient", WHO.treasury);
  const id = keccak256(AbiCoder.defaultAbiCoder().encode(["address", "address", "address", "address", "uint256"], mp));
  if (fee) await must(m, M, "setFee", mp, fee);
  const market = async () => { const r = await must(m, M, "market", id); return [r[0], r[1], r[2], r[3]].map(String); };
  const pos = async (w) => (await must(m, M, "position", id, WHO[w])).map(String);
  let price = 2000n * 10n ** 24n; // loan token 6 decimals, collateral 18, scale 1e36
  const steps = [];
  const pick = (xs) => xs[Number(rnd(xs.length))];
  for (let i = 0; i < STEPS; i++) {
    t += [0n, 1n, 60n, 86400n, 2592000n][Number(rnd(5))];
    const next = pick(["supply", "withdraw", "withdraw", "supply_collateral", "withdraw_collateral", "borrow", "borrow", "repay", "repay", "liquidate", "liquidate", "liquidate"]);
    // Most liquidations follow a price fall, some of them past the debt; prices recover later.
    if (i >= 5) price = next === "liquidate" ? (rnd(4) ? price * (30n + rnd(60)) / 100n : price) : price < 1500n * 10n ** 24n ? 2000n * 10n ** 24n : price * (95n + rnd(11)) / 100n;
    await must(h, HI, "set", price, rate);
    const [SA, SS, BA] = (await market()).map(BigInt), kind = i < 5 ? ["supply", "supply", "supply_collateral", "supply_collateral", "borrow"][i]
      : next;
    const who = i < 5 ? ["lender", "peer", "borrower", "other", "borrower"][i] : ["supply", "withdraw"].includes(kind) ? pick(["lender", "peer", ...(fee ? ["treasury"] : [])]) : pick(["borrower", "borrower", "other"]);
    const [ps, pb, pc] = (await pos(who)).map(BigInt), max = pc * price / 10n ** 36n * lltv / WAD;
    const dust = rnd(6) === 0n ? 1n + rnd(9) : 0n;
    let assets = 0n, shares = 0n;
    if (kind === "supply") { if (rnd(3) === 0n && SS) shares = dust || 1n + rnd(SS); else assets = dust || 10n ** 9n + rnd(10n ** 12n); }
    else if (kind === "withdraw") { const r = rnd(3); if (r === 0n) shares = ps; else if (r === 1n) shares = dust || rnd(ps + 2n); else assets = dust || rnd((ps * (SA + 1n)) / (SS + 10n ** 6n) + 2n); }
    else if (kind === "supply_collateral") assets = dust || 10n ** 16n + rnd(10n ** 20n);
    else if (kind === "withdraw_collateral") assets = dust || rnd(pc + 2n);
    else if (kind === "borrow") { if (rnd(4) === 0n && pb) shares = dust || rnd(pb); else assets = dust || (i < 5 ? max * 95n / 100n : rnd(max + 2n)); if (i < 5 && assets > SA) assets = SA * 9n / 10n; }
    else if (kind === "repay") { const r = rnd(3); if (r === 0n) shares = pb; else if (r === 1n) shares = dust || rnd(pb + 2n); else assets = dust || rnd(BA + 2n); }
    else if (rnd(3) !== 0n) assets = rnd(3) !== 0n ? pc : dust || rnd(pc + 2n); else shares = rnd(3) === 0n ? pb : dust || rnd(pb + 2n);
    const from = kind === "liquidate" ? WHO.keeper : WHO[who], A = WHO[who];
    const data = { supply: () => ["supply", [mp, assets, shares, A, "0x"]], withdraw: () => ["withdraw", [mp, assets, shares, A, A]], supply_collateral: () => ["supplyCollateral", [mp, assets, A, "0x"]],
      withdraw_collateral: () => ["withdrawCollateral", [mp, assets, A, A]], borrow: () => ["borrow", [mp, assets, shares, A, A]], repay: () => ["repay", [mp, assets, shares, A, "0x"]], liquidate: () => ["liquidate", [mp, A, assets, shares, "0x"]] }[kind]();
    const r = await raw(m, M.encodeFunctionData(...data), from), e = r.execResult.exceptionError;
    const step = { t: Number(t - start), price: String(price), kind, who, ...(assets ? { assets: String(assets) } : {}), ...(shares ? { shares: String(shares) } : {}) };
    if (e) { const b = bytesToHex(r.execResult.returnValue); let why = "panic"; try { why = b.startsWith("0x08c379a0") ? new Interface(["function Error(string)"]).decodeFunctionData("Error", b)[0] : "panic"; } catch { /* a panic has no text */ } step.refused = String(why); }
    else {
      const o = [...M.decodeFunctionResult(data[0], r.execResult.returnValue)].map(String); if (o.length) step.out = o;
      step.events = (r.execResult.logs ?? []).map(([, topics, d]) => { const p = EV.parseLog({ topics: topics.map(bytesToHex), data: bytesToHex(d) }); return { event: p.name, ...Object.fromEntries(p.fragment.inputs.filter((x) => !["id", "caller", "receiver"].includes(x.name)).map((x) => { const v = p.args[x.name]; return [x.name, x.type === "address" ? NAME[v.toLowerCase()] ?? "?" : String(v)]; })) }; });
    }
    step.market = await market(); step.position = await pos(who);
    steps.push(step);
  }
  const final = {}; for (const w of Object.keys(WHO)) final[w] = await pos(w);
  return { seed, lltv: String(lltv), fee: String(fee), rate: String(rate), steps, final };
}
const scenarios = []; for (let s = 0; s < SEEDS; s++) scenarios.push(await run(s));
const text = JSON.stringify({ schema: "morpho-solidity-vectors/1", issue: 795, synthetic: true, contract: "morpho-org/morpho-blue@v1.0.0", commit: "55d2d99304fb3fb930c688462ae2ccabb1d533ad", compiler: "solc 0.8.19",
  $comment: "Written by scripts/oracle/morpho-solidity-vectors.mjs. market = [supplyAssets, supplyShares, borrowAssets, borrowShares]; position = [supplyShares, borrowShares, collateral].", scenarios }).replace(/(\{"seed")/g, "\n$1").replace(/(\{"t":)/g, "\n $1") + "\n";
fs.writeFileSync(OUT, text);
const all = scenarios.flatMap((s) => s.steps), by = {};
for (const s of all) (by[s.kind] ??= {})[s.refused ?? "ok"] = (by[s.kind]?.[s.refused ?? "ok"] ?? 0) + 1;
console.log(all.length, "steps,", text.length, "bytes", JSON.stringify(by), "bad debt:", all.filter((s) => s.events?.some((e) => e.event === "Liquidate" && e.badDebtShares !== "0")).length);
