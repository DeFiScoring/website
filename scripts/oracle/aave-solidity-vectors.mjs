/* Golden vectors from the Aave V3 contracts themselves (#790).
 *
 * Compiles the published Solidity of each contract version, runs the synthetic
 * scenarios of test/lib/aave-scenarios.mjs through the real token contracts,
 * GenericLogic and LiquidationLogic in a local EVM, and writes what they give
 * to test/fixtures/lending-pilot/aave-solidity-vectors.json.
 *
 * The harness below stands in for the pool: it is the storage, the price oracle
 * and a rate strategy that returns zero. The index updates, prices and amounts
 * are the scenarios' own. No node, no chain, no key; nothing is fetched. This is
 * run by hand, because it needs two things the repository does not hold:
 *
 *   --sources DIR  one folder per version: core v1.19.4 as 3.0/, and origin
 *                  v3.1.0 to v3.7.0 as 3.1.0/ to 3.7.0/ (git archive of each tag)
 *   --modules DIR  a node_modules with solc, @ethereumjs/evm, /common, /util, ethers
 *                  and @openzeppelin/contracts 5.1.0
 *   [--count N]    generated markets per version (default 40), beside the named boundary cases
 *    [--out FILE]
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { BOUNDARIES, VERSIONS, scenario } from "../../test/lib/aave-scenarios.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i < 0 ? d : process.argv[i + 1]; };
const SOURCES = path.resolve(arg("sources", ".")), MODULES = path.resolve(arg("modules", "node_modules"));
const COUNT = Number(arg("count", 40)), ONLY = arg("versions", "").split(",").filter(Boolean);
const OUT = arg("out", fileURLToPath(new URL("../../test/fixtures/lending-pilot/aave-solidity-vectors.json", import.meta.url)));
const req = createRequire(pathToFileURL(path.join(MODULES, "x.js")));
const solc = req("solc"), { createEVM } = req("@ethereumjs/evm"), { Common, Mainnet } = req("@ethereumjs/common"), { createAddressFromString, hexToBytes, bytesToHex } = req("@ethereumjs/util"), { Interface, AbiCoder } = req("ethers");

const TAGS = { "3.0": ["aave/aave-v3-core@v1.19.4", "b74526a7bc67a3a117a1963fc871b3eb8cea8435"], "3.1": ["aave-dao/aave-v3-origin@v3.1.0", "e627c7428cbb358b9c84b601a009a86b4b871c08"], "3.2": ["aave-dao/aave-v3-origin@v3.2.0", "7c6023e64a1c462f138997ec122d49a97a3d4890"], "3.3": ["aave-dao/aave-v3-origin@v3.3.0", "5431379f8beb4d7128c84a81ced3917d856efa84"], "3.4": ["aave-dao/aave-v3-origin@v3.4.0", "d7a64127dbecb944a73670fbe6fba136329d9e15"], "3.5": ["aave-dao/aave-v3-origin@v3.5.0", "6138e1fda45884b6547d094a1ddeef43dcab4977"], "3.6": ["aave-dao/aave-v3-origin@v3.6.0", "5a230ec82fcb10afc7fe7cffa8978752fb17aa2b"], "3.7": ["aave-dao/aave-v3-origin@v3.7.0", "cff15de6d1271b0c800fc001f4aea4c263e8a597"] };
const ROOT = (v) => (v === "3.0" ? "3.0/contracts" : v === "3.1" ? "3.1.0/src/core/contracts" : `${v}.0/src/contracts`);
const INST = (v) => (v === "3.1" ? "3.1.0/src/core/instances" : `${v}.0/src/contracts/instances`);

function harness(v) {
  const n = Number(v.split(".")[1]), stable = n <= 1, tokenMath = n >= 5, C = ROOT(v);
  const at = n === 0 ? { a: [`${C}/protocol/tokenization/AToken.sol`, "AToken"], d: [`${C}/protocol/tokenization/VariableDebtToken.sol`, "VariableDebtToken"], s: [`${C}/protocol/tokenization/StableDebtToken.sol`, "StableDebtToken"] }
    : { a: [`${INST(v)}/ATokenInstance.sol`, "ATokenInstance"], d: [`${INST(v)}/VariableDebtTokenInstance.sol`, "VariableDebtTokenInstance"], s: [`${INST(v)}/StableDebtTokenInstance.sol`, "StableDebtTokenInstance"] };
  const src = `// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.10;
import {DataTypes} from '${C}/protocol/libraries/types/DataTypes.sol';
import {GenericLogic} from '${C}/protocol/libraries/logic/GenericLogic.sol';
import {LiquidationLogic} from '${C}/protocol/libraries/logic/LiquidationLogic.sol';
import {IPool} from '${C}/interfaces/IPool.sol';
import {${at.a[1]}} from '${at.a[0]}';
import {${at.d[1]}} from '${at.d[0]}';
${stable ? `import {${at.s[1]}} from '${at.s[0]}';` : ""}
${tokenMath ? `import {TokenMath} from '${C}/protocol/libraries/helpers/TokenMath.sol';` : ""}
contract Plain { fallback() external { assembly { mstore(0, 1) return(0, 32) } } }
// From 3.4 a token implementation refuses to be initialized itself.
contract Proxy {
  address internal immutable to;
  constructor(address t) { to = t; }
  fallback() external { address t = to; assembly { calldatacopy(0, 0, calldatasize()) let ok := delegatecall(gas(), t, 0, calldatasize(), 0, 0) returndatacopy(0, 0, returndatasize()) if iszero(ok) { revert(0, returndatasize()) } return(0, returndatasize()) } }
}
contract Harness {
  mapping(address => DataTypes.ReserveData) internal reserves;
  mapping(uint256 => address) internal list;
  mapping(address => DataTypes.UserConfigurationMap) internal users;
  mapping(uint8 => DataTypes.EModeCategory) internal cats;
  mapping(address => uint256) internal prices;
  mapping(address => uint8) internal mode;
  // Everything the contracts ask of the pool, provider or rate strategy that no check here reads.
  fallback() external { assembly { calldatacopy(0, calldatasize(), 96) return(0, 96) } }
  function ADDRESSES_PROVIDER() external view returns (address) { return address(this); }
  function getAssetPrice(address a) external view returns (uint256) { return prices[a]; }
  function getReserveNormalizedIncome(address a) external view returns (uint256) { return reserves[a].liquidityIndex; }
  function getReserveNormalizedVariableDebt(address a) external view returns (uint256) { return reserves[a].variableBorrowIndex; }
  function setPrice(address a, uint256 p) external { prices[a] = p; }
  function setMode(address u, uint8 c) external { mode[u] = c; }
  function setFlags(address u, uint256 data) external { users[u].data = data; }
  function getFlags(address u) external view returns (uint256) { return users[u].data; }
  function addReserve(uint16 id, uint256 config) external returns (address asset) {
    asset = address(new Plain());
    list[id] = asset;
    DataTypes.ReserveData storage r = reserves[asset];
    r.id = id; r.configuration.data = config;
    IPool p = IPool(address(this));
    ${n >= 4 ? `r.aTokenAddress = address(new Proxy(address(new ${at.a[1]}(p, address(0), address(uint160(0x7e))))));
    r.variableDebtTokenAddress = address(new Proxy(address(new ${at.d[1]}(p, address(0)))));
    ${at.a[1]}(r.aTokenAddress).initialize(p, asset, 18, 'a', 'a', '');
    ${at.d[1]}(r.variableDebtTokenAddress).initialize(p, asset, 18, 'v', 'v', '');` : `${at.a[1]} a = new ${at.a[1]}(p);
    ${at.d[1]} d = new ${at.d[1]}(p);
    r.aTokenAddress = address(a); r.variableDebtTokenAddress = address(d); r.interestRateStrategyAddress = address(this);
    initA(a, asset); initD(d, asset);`}
    ${stable ? `r.stableDebtTokenAddress = address(new ${at.s[1]}(p)); initS(${at.s[1]}(r.stableDebtTokenAddress), asset);` : ""}
    ${n >= 1 ? "r.virtualUnderlyingBalance = type(uint128).max / 2;" : ""}
  }
  ${n <= 3 ? `function initA(${at.a[1]} a, address asset) internal { a.initialize(IPool(address(this)), address(uint160(0x7e)), asset, ${at.a[1] ? "INCENTIVES" : ""}, 18, 'a', 'a', ''); }
  function initD(${at.d[1]} d, address asset) internal { d.initialize(IPool(address(this)), asset, INCENTIVES, 18, 'v', 'v', ''); }` : ""}
  ${stable ? `function initS(${at.s[1]} s, address asset) internal { s.initialize(IPool(address(this)), asset, INCENTIVES, 18, 's', 's', ''); }` : ""}
  function setIndex(address a, uint128 li, uint128 vbi) external {
    reserves[a].liquidityIndex = li; reserves[a].variableBorrowIndex = vbi; touch(a);
  }
  function touch(address a) public { reserves[a].lastUpdateTimestamp = uint40(block.timestamp); }
  function setCategory(uint8 id, uint16 ltv, uint16 lt, uint16 bonus, address source, uint128 coll, uint128 borrowable, uint128 zero, bool isolated) external {
    DataTypes.EModeCategory storage c = cats[id];
    c.ltv = ltv; c.liquidationThreshold = lt; c.liquidationBonus = bonus;
    ${n <= 1 ? "c.priceSource = source;" : "c.collateralBitmap = coll; c.borrowableBitmap = borrowable;"}
    ${n >= 6 ? "c.ltvzeroBitmap = zero;" : ""} ${n >= 7 ? "c.isolated = isolated;" : ""}
  }
  function setIso(address a, uint128 x) external { ${n <= 6 ? "reserves[a].isolationModeTotalDebt = x;" : ""} }
  function getIso(address a) external view returns (uint256) { return ${n <= 6 ? "reserves[a].isolationModeTotalDebt" : "0"}; }
  function getDeficit(address a) external view returns (uint256) { return ${n >= 3 ? "reserves[a].deficit" : "0"}; }
  function supply(address a, address u, uint256 x) external { uint256 i = reserves[a].liquidityIndex; ${at.a[1]}(reserves[a].aTokenAddress).mint(u, u, ${tokenMath ? "TokenMath.getATokenMintScaledAmount(x, i)" : "x"}, i); }
  function withdraw(address a, address u, uint256 x) external { uint256 i = reserves[a].liquidityIndex; ${at.a[1]}(reserves[a].aTokenAddress).burn(u, u, x, ${tokenMath ? "TokenMath.getATokenBurnScaledAmount(x, i), " : ""}i); }
  function borrow(address a, address u, uint256 x) external { uint256 i = reserves[a].variableBorrowIndex; ${at.d[1]}(reserves[a].variableDebtTokenAddress).mint(u, u, x, ${tokenMath ? "TokenMath.getVTokenMintScaledAmount(x, i), " : ""}i); }
  function repay(address a, address u, uint256 x) external { uint256 i = reserves[a].variableBorrowIndex; ${at.d[1]}(reserves[a].variableDebtTokenAddress).burn(u, ${tokenMath ? "TokenMath.getVTokenBurnScaledAmount(x, i)" : "x"}, i); }
  ${n === 0 ? `function stableMint(address a, address u, uint256 x, uint256 rate) external { StableDebtToken(reserves[a].stableDebtTokenAddress).mint(u, u, x, rate); }
  function stableBurn(address a, address u, uint256 x) external { StableDebtToken(reserves[a].stableDebtTokenAddress).burn(u, x); }` : ""}
  function aToken(address a) external view returns (address) { return reserves[a].aTokenAddress; }
  function position(address a, address u) external view returns (uint256 sa, uint256 ba, uint256 sv, uint256 bv, uint256 bs) {
    ${at.a[1]} x = ${at.a[1]}(reserves[a].aTokenAddress); ${at.d[1]} y = ${at.d[1]}(reserves[a].variableDebtTokenAddress);
    return (x.scaledBalanceOf(u), x.balanceOf(u), y.scaledBalanceOf(u), y.balanceOf(u), ${n === 0 ? "StableDebtToken(reserves[a].stableDebtTokenAddress).balanceOf(u)" : "0"});
  }
  function account(address u) external view returns (uint256 c, uint256 d, uint256 ltv, uint256 lt, uint256 hf, bool zero) {
    return GenericLogic.calculateUserAccountData(reserves, list, cats, DataTypes.CalculateUserAccountDataParams({userConfig: users[u], ${n <= 3 ? "reservesCount: 18, " : ""}user: u, oracle: address(this), userEModeCategory: mode[u]}));
  }
  function liquidate(address c, address d, address u, uint256 x) external {
    LiquidationLogic.executeLiquidationCall(reserves, list, users, cats, DataTypes.ExecuteLiquidationCallParams({
      ${n <= 3 ? "reservesCount: 18, user: u, userEModeCategory: mode[u]," : "liquidator: address(uint160(0x11)), borrower: u, borrowerEModeCategory: mode[u], interestRateStrategyAddress: address(this),"}
      ${n <= 6 ? "priceOracleSentinel: address(0)," : ""}
      debtToCover: x, collateralAsset: c, debtAsset: d, receiveAToken: false, priceOracle: address(this)}));
  }
}`;
  const incentives = n === 0 || n <= 3 ? `import {IAaveIncentivesController} from '${C}/interfaces/IAaveIncentivesController.sol';` : "";
  return src.replace("contract Plain", `${incentives}\ncontract Plain`).replaceAll("INCENTIVES", "IAaveIncentivesController(address(0))");
}

function findImport(name) {
  const fixed = name.replace(/^aave-v3-core\//, "3.1.0/src/core/").replace(/^openzeppelin-contracts\/contracts\//, "@oz/").replace(/^@openzeppelin\/contracts\//, "@oz/");
  const file = fixed.startsWith("@oz/") ? path.join(MODULES, "@openzeppelin/contracts", fixed.slice(4)) : path.join(SOURCES, fixed);
  return fs.existsSync(file) ? { contents: fs.readFileSync(file, "utf8") } : { error: `not found: ${name}` };
}

function compile(v) {
  const input = { language: "Solidity", sources: { "Harness.sol": { content: harness(v) } }, settings: { optimizer: { enabled: true, runs: 1 }, viaIR: false, evmVersion: "shanghai", outputSelection: { "*": { "*": ["abi", "evm.bytecode", "evm.deployedBytecode"] } } } };
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImport }));
  const errors = (out.errors ?? []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(`${v}\n${errors.slice(0, 6).map((e) => e.formattedMessage).join("\n")}`);
  const libs = new Map();
  const link = (code) => {
    let hex = code.object;
    for (const [file, names] of Object.entries(code.linkReferences)) for (const [name, places] of Object.entries(names)) {
      const id = `${file}:${name}`;
      if (!libs.has(id)) { libs.set(id, { address: `0x${(0xaa000 + libs.size).toString(16).padStart(40, "0")}`, code: null }); libs.get(id).code = link(out.contracts[file][name].evm.deployedBytecode); }
      for (const p of places) hex = hex.slice(0, p.start * 2) + libs.get(id).address.slice(2) + hex.slice((p.start + p.length) * 2);
    }
    return hex;
  };
  const H = out.contracts["Harness.sol"].Harness;
  return { code: link(H.evm.bytecode), libs, abi: new Interface(H.abi) };
}

const LOGS = new Interface(["event LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed user, uint256 debtToCover, uint256 liquidatedCollateralAmount, address liquidator, bool receiveAToken)", "event DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated)", "event Transfer(address indexed from, address indexed to, uint256 value)", "function transfer(address,uint256) returns (bool)"]);
// The reasons a scenario can meet, as each version words them.
const REVERTS = { 45: "hf", 46: "collateral", 47: "debt", 103: "dust", HealthFactorNotBelowThreshold: "hf", CollateralCannotBeLiquidated: "collateral", SpecifiedCurrencyNotBorrowedByUser: "debt", MustNotLeaveDust: "dust" };
const NAMED = new Interface(Object.keys(REVERTS).filter((k) => /^[A-Z]/.test(k)).map((k) => `error ${k}()`));

async function run(built, v, seed) {
  const evm = await createEVM({ common: new Common({ chain: Mainnet, hardfork: "shanghai" }), allowUnlimitedContractSize: true, allowUnlimitedInitCodeSize: true });
  const who = { borrower: `0x${"b0".repeat(20)}`, peer: `0x${"b1".repeat(20)}`, treasury: `0x${"7e".padStart(40, "0")}` }, ME = `0x${"11".padStart(40, "0")}`;
  let time = 0n;
  const raw = async (to, data, caller = ME) => evm.runCall({ to: to && createAddressFromString(to), caller: createAddressFromString(caller), origin: createAddressFromString(caller), data: hexToBytes(data), gasLimit: 10n ** 12n, block: { header: { number: 1n, timestamp: time, coinbase: createAddressFromString(ME), gasLimit: 10n ** 13n, difficulty: 0n, prevRandao: new Uint8Array(32), baseFeePerGas: 0n, getBlobGasPrice: () => 0n } } });
  for (const l of built.libs.values()) await evm.stateManager.putCode(createAddressFromString(l.address), hexToBytes(`0x${l.code}`));
  const made = await raw(undefined, `0x${built.code}`);
  if (made.execResult.exceptionError) throw new Error(`deploy ${v}: ${made.execResult.exceptionError.error}`);
  const pool = made.createdAddress.toString();
  const call = async (fn, ...args) => {
    const r = await raw(pool, built.abi.encodeFunctionData(fn, args));
    if (r.execResult.exceptionError) throw new Error(`${v}/${seed} ${fn}(${args}): ${r.execResult.exceptionError.error} ${bytesToHex(r.execResult.returnValue)}`);
    return built.abi.decodeFunctionResult(fn, r.execResult.returnValue);
  };
  const s = scenario(v, seed), m = s.manifest, n = Number(v.split(".")[1]), asset = {}, flags = Object.fromEntries(Object.keys(who).map((a) => [a, 0n]));
  time = BigInt(m.block_times[m.start_state.block]);
  for (const [r, c] of Object.entries(m.reserves)) {
    const B = BigInt, config = B(c.ltv_bps) | B(c.lt_bps) << 16n | B(c.liquidation_bonus_bps) << 32n | B(c.decimals) << 48n | 1n << 56n | 1n << 58n | (c.borrowable_in_isolation ? 1n << 61n : 0n) | B(c.liquidation_protocol_fee_bps) << 152n | (n <= 1 ? B(c.emode_category) << 168n : 0n) | B(c.debt_ceiling ?? 0) << 212n | (n >= 1 ? 1n << 252n : 0n);
    asset[r] = built.abi.decodeFunctionResult("addReserve", (await raw(pool, built.abi.encodeFunctionData("addReserve", [c.reserve_id, config]))).execResult.returnValue)[0];
    await call("setIndex", asset[r], m.start_state.indices[r].liquidity_index, m.start_state.indices[r].variable_borrow_index);
    await call("setPrice", asset[r], m.oracle_rounds[r].price);
  }
  const feed = `0x${"fe".repeat(20)}`;
  if (m.oracle_rounds["EMODE-1"]) await call("setPrice", feed, m.oracle_rounds["EMODE-1"].price);
  for (const [id, c] of Object.entries(m.emode_categories)) await call("setCategory", id, c.ltv_bps, c.lt_bps, c.liquidation_bonus_bps, c.price_source ? feed : `0x${"0".repeat(40)}`, c.collateral_bitmap ?? 0, c.borrowable_bitmap ?? 0, c.ltvzero_bitmap ?? 0, c.isolated ?? false);
  await call("setMode", who.borrower, m.start_state.emode.borrower);
  const position = async (r) => [...(await call("position", asset[r], who.borrower))].map(String);
  for (const e of m.events) {
    time = BigInt(m.block_times[e.block]);
    const a = asset[e.reserve], u = who[e.account];
    if (e.type === "index_update") await call("setIndex", a, e.liquidity_index, e.variable_borrow_index);
    else if (["supply", "withdraw", "borrow", "repay"].includes(e.type)) await call(e.type, a, u, e.amount);
    else if (e.type === "collateral") flags[e.account] |= 2n << BigInt(2 * m.reserves[e.reserve].reserve_id);
    else if (e.type === "transfer") { const r = await raw((await call("aToken", a))[0], LOGS.encodeFunctionData("transfer", [who[e.to], e.amount]), who[e.from]); if (r.execResult.exceptionError) throw new Error(`${v}/${seed} transfer`); }
    else if (e.type === "stable_borrow") await call("stableMint", a, u, e.amount, e.rate);
    else if (e.type === "stable_repay") await call("stableBurn", a, u, e.amount);
    else if (e.type === "stable_rebalance") { const all = (await position(e.reserve))[4]; await call("stableBurn", a, u, all); await call("stableMint", a, u, all, e.rate); }
    else if (e.type === "rate_swap") {
      const p = await position(e.reserve);
      if (e.to === "variable") { await call("stableBurn", a, u, p[4]); await call("borrow", a, u, p[4]); } else { await call("repay", a, u, p[3]); await call("stableMint", a, u, p[3], e.rate); }
    } else throw new Error(e.type);
  }
  for (const [r, c] of Object.entries(m.reserves)) { const p = await position(r); if (p[3] !== "0" || p[4] !== "0") flags.borrower |= 1n << BigInt(2 * c.reserve_id); await call("touch", asset[r]); }
  await call("setFlags", who.borrower, flags.borrower);
  const state = async () => {
    const a = [...(await call("account", who.borrower))];
    return { balances: Object.fromEntries(await (async () => { const o = []; for (const r of Object.keys(m.reserves)) o.push([r, await position(r)]); return o; })()), account: [a[0], a[1], a[2], a[3]].map(String).concat(a[1] === 0n ? null : String(a[4])) };
  };
  const before = await state();
  // The isolated total comes from the scenario's own borrows and repayments: the harness has no borrow logic.
  const { SecondReader } = await import("../../test/lib/aave-second-reader.mjs");
  const iso = new SecondReader(m).state().isolation;
  for (const [r, x] of Object.entries(iso)) await call("setIso", asset[r], x);
  const { ask } = s, cap = ask.debt_to_cover === "max" ? 2n ** 255n : BigInt(ask.debt_to_cover);
  const res = (await raw(pool, built.abi.encodeFunctionData("liquidate", [asset[ask.collateral_reserve], asset[ask.debt_reserve], who.borrower, cap]))).execResult;
  let out;
  if (res.exceptionError) {
    const data = bytesToHex(res.returnValue), said = data.startsWith("0x08c379a0") ? AbiCoder.defaultAbiCoder().decode(["string"], `0x${data.slice(10)}`)[0] : NAMED.parseError(data)?.name;
    const why = REVERTS[said ?? "?"];
    if (!why) throw new Error(`${v}/${seed} liquidation reverted: ${data} ${res.exceptionError.error}`);
    out = { revert: why };
  } else {
    const logs = (res.logs ?? []).map(([, topics, data]) => LOGS.parseLog({ topics: topics.map(bytesToHex), data: bytesToHex(data) })).filter(Boolean), name = Object.fromEntries(Object.entries(asset).map(([r, a]) => [a.toLowerCase(), r]));
    const done = logs.find((l) => l.name === "LiquidationCall").args, data = BigInt((await call("getFlags", who.borrower))[0]);
    out = {
      paid: String(done.debtToCover), to_liquidator: String(done.liquidatedCollateralAmount), fee_sent: String(logs.find((l) => l.name === "Transfer" && l.args.to.toLowerCase() === who.treasury)?.args.value ?? 0n),
      collateral_gone: ((data >> BigInt(2 * m.reserves[ask.collateral_reserve].reserve_id + 1)) & 1n) === 0n,
      deficits: Object.fromEntries(logs.filter((l) => l.name === "DeficitCreated").map((l) => [name[l.args.debtAsset.toLowerCase()], String(l.args.amountCreated)])),
      after: await state(), isolation: {},
    };
    for (const r of Object.keys(iso)) out.isolation[r] = String((await call("getIso", asset[r]))[0]);
  }
  return { seed, input: crypto.createHash("sha256").update(JSON.stringify(s)).digest("hex").slice(0, 16), before, liquidation: out };
}

const doc = { note: "SYNTHETIC. Markets are generated by test/lib/aave-scenarios.mjs; none is a real account, price or block. The numbers were computed by the published Aave V3 contracts, compiled and run in a local EVM by scripts/oracle/aave-solidity-vectors.mjs. Do not edit by hand.", compiler: solc.version(), columns: { balances: ["scaled_supply", "supply", "scaled_debt", "debt", "stable_debt"], account: ["collateral_base", "debt_base", "avg_ltv_bps", "avg_lt_bps", "health_factor_wad"] }, versions: {} };
for (const v of ONLY.length ? ONLY : VERSIONS) {
  const built = compile(v), vectors = [];
  for (const seed of [...Object.keys(BOUNDARIES), ...Array.from({ length: COUNT }, (_, i) => i + 1)]) vectors.push(await run(built, v, seed));
  doc.versions[v] = { source: TAGS[v][0], commit: TAGS[v][1], vectors };
  const tally = {}; for (const x of vectors) { const k = x.liquidation.revert ?? (Object.keys(x.liquidation.deficits).length ? "deficit" : "done"); tally[k] = (tally[k] ?? 0) + 1; }
  console.log(v, vectors.length, JSON.stringify(tally));
}
fs.writeFileSync(OUT, `${JSON.stringify(doc).replace(/\{"seed"/g, '\n{"seed"').replace(/("3\.\d":)/g, "\n$1")}\n`);
console.log(`wrote ${OUT}`);
