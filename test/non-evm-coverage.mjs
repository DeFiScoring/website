// #187 coverage calculator for the first non-EVM adapter decision. Runs on a
// SYNTHETIC snapshot (the real third-party snapshot is not committed; the
// decision record holds its sha256). Checks the scenario arithmetic, that
// unknown home chains are never covered, the TRON and XRPL reclassification,
// and that the supported-EVM list matches worker/lib/chains.js.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run, classify, parseCsv, covered } from "../scripts/coverage/non-evm-coverage.mjs";
import { CHAINS } from "../worker/lib/chains.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const decision = JSON.parse(fs.readFileSync(path.join(root, "docs/decisions/first-non-evm-adapter.json"), "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}
const T = "2026-01-01T00:00:00Z", U = "synthetic://snapshot";
const rows = [
  [1, "syn-btc", "native_l1", 600, "Bitcoin", "bitcoin_utxo"],
  [2, "syn-eth", "native_l1", 200, "Ethereum", "evm"],
  [3, "syn-usd", "stablecoin", 100, "unknown", "unknown"],
  [4, "syn-xrp", "native_l1", 50, "XRP Ledger", "other_account"],
  [5, "syn-trx", "native_l1", 40, "TRON", "evm"],
  [6, "syn-etc", "native_l1", 30, "Ethereum Classic", "evm"],
  [7, "syn-tok", "protocol_token", 20, "Ethereum", "evm"],
  [8, "syn-sol", "native_l1", 10, "Solana", "solana"],
];
const csv = "rank,coingecko_id,symbol,name,market_cap_usd,asset_type,home_chain,chain_family,retrieved_at_utc,source_url\n" +
  rows.map(([r, id, t, cap, h, f]) => `${r},${id},${id},${id},${cap},${t},${h},${f},${T},${U}`).join("\n") + "\n";
const out = run(csv, decision);
const sc = (u, id) => out[u].scenarios.find((s) => s.id === id);
const near = (a, b) => Math.abs(a - b) < 1e-12;

check("native universe: 6 native assets (stablecoin and token excluded)", out.native_assets.n === 6);
check("S0 (supported EVM today) covers only syn-eth: 200/930 of native cap", sc("native_assets", "S0").entities === 1 && near(sc("native_assets", "S0").cap_share, 200 / 930));
check("S1 (any EVM) adds Ethereum Classic but not TRON (reclassified)", sc("native_assets", "S1").entities === 2 && near(sc("native_assets", "S1").cap_share, 230 / 930));
check("S2 (+Bitcoin) = 830/930", near(sc("native_assets", "S2").cap_share, 830 / 930));
check("S3 (+XRPL) adds only the XRPL row, not other account-model chains", near(sc("native_assets", "S3").cap_share, 280 / 930));
check("S5 (+TRON) covers the TRON row", near(sc("native_assets", "S5").cap_share, 270 / 930));
check("S6 (+BTC +XRPL +SOL) = 890/930", near(sc("native_assets", "S6").cap_share, 890 / 930));
check("all rows: the unknown-home stablecoin is never covered and is listed", out.all_top_n.unknown_home_or_family.ids.includes("syn-usd") && out.all_top_n.scenarios.every((s) => s.cap_share < 1));
const c = classify(parseCsv(csv), decision);
check("TRON reclassified to 'tron', XRP Ledger to 'xrpl'", c.find((r) => r.coingecko_id === "syn-trx").chain_family === "tron" && c.find((r) => r.coingecko_id === "syn-xrp").chain_family === "xrpl");
check("an unknown home chain is not covered even when 'any EVM' is on", !covered({ home_chain: "unknown", chain_family: "evm" }, { any_evm: true }, decision));
check("the snapshot hash is the sha256 of the exact bytes", /^[0-9a-f]{64}$/.test(out.snapshot_sha256) && run(csv + " ", decision).snapshot_sha256 !== out.snapshot_sha256);
check("supported-EVM list has one entry per chain in worker/lib/chains.js", decision.supported_evm_home_chains.length === CHAINS.length && CHAINS.length === 11, CHAINS.map((x) => x.name));
check("decision JSON records that the third-party snapshot is not committed, with attribution", decision.snapshot.committed === false && /CoinGecko/.test(decision.snapshot.attribution) && /^[0-9a-f]{64}$/.test(decision.snapshot.sha256));
const rec = fs.readFileSync(path.join(root, "docs/decisions/first-non-evm-adapter.md"), "utf8");
check("decision record quotes the snapshot hash and makes no rating", rec.includes(decision.snapshot.sha256) && !/\b(rated|rating) (bitcoin|xrp|solana)\b/i.test(rec));

// Reject bad evidence before any scenario is compared. Keep the fixtures
// synthetic and check that failure messages never repeat the provider row.
function refuses(input, reason) {
  try { run(input, decision); }
  catch (err) { return reason.test(err.message) && !err.message.includes("private-marker"); }
  return false;
}
for (const cap of ["", " ", "-3", "NaN", "Infinity", "1e309", "0x10", "1e-999"]) {
  check(`reject invalid market cap ${JSON.stringify(cap)}`,
    refuses(csv.replace(",600,", `,${cap},`), /market_cap_usd/), cap);
}
check("zero is an observation when the denominator is positive",
  run(csv.replace(",600,", ",0,"), decision).native_assets.n === 6, "zero");
check("duplicate asset ID even at a different rank",
  refuses(csv.replace("2,syn-eth,", "2,syn-btc,"), /coingecko_id/), "id");
check("missing asset ID", refuses(csv.replace("1,syn-btc,", "1,,"), /coingecko_id/), "id");
check("repeated rank", refuses(csv.replace("2,syn-eth,", "1,syn-eth,"), /rank/), "rank");
check("invalid rank", refuses(csv.replace("1,syn-btc,", "1.5,syn-btc,"), /rank/), "rank");
check("duplicate header", refuses(csv.replace(",name,", ",rank,"), /header/), "schema");
check("missing cap header", refuses(csv.replace("market_cap_usd", "wrong"), /header/), "schema");
check("malformed row is not echoed", refuses(csv + "private-marker,broken", /row/), "redaction");
check("no native assets", refuses(csv.replaceAll("native_l1", "stablecoin"), /denominator/), "empty");
check("no native capitalization", refuses(csv.replace(/,\d+,native_l1/g, ",0,native_l1"), /denominator/), "zero");
check("overflowing total", refuses(csv.replace(",600,", ",1e308,").replace(",200,", ",1e308,"), /denominator/), "overflow");
const crlf = run(csv.replaceAll("\n", "\r\n"), decision);
check("CRLF retains original hash identity and equivalent coverage",
  crlf.snapshot_sha256 !== out.snapshot_sha256 && JSON.stringify(crlf.native_assets) === JSON.stringify(out.native_assets), "CRLF");
const [header, ...body] = csv.trim().split("\n");
const shuffled = run([header, ...body.reverse()].join("\n"), decision);
check("reordering distinct rows preserves scenario results",
  JSON.stringify(shuffled.all_top_n.scenarios) === JSON.stringify(out.all_top_n.scenarios), "order");

check("unsupported quoting cannot silently change an asset identity",
  refuses(csv.replace("1,syn-btc,", '1,"syn-btc",'), /row/), "quote");
const unusualFamily = run(csv.replace("Bitcoin,bitcoin_utxo", "constructor,__proto__"), decision);
check("source labels are data even if they match prototype property names",
  unusualFamily.native_families_by_cap.some((r) => r.family === "__proto__" && near(r.cap_share_of_native, 600 / 930)), "family");

// Labels are matched exactly, so a label in another case must stop the run.
check("'Unknown' is not read as a known home chain that any-EVM covers",
  refuses(csv.replace("Ethereum Classic,evm", "Unknown,evm"), /home_chain/), "home");
check("an asset type in another case does not leave the native universe unnoticed",
  refuses(csv.replace("600,native_l1", "600,Native_L1"), /asset_type/), "type");
check("a chain family in another case does not leave its scenario unnoticed",
  refuses(csv.replace("Bitcoin,bitcoin_utxo", "Bitcoin,Bitcoin_UTXO"), /chain_family/), "family");
check("the same asset ID in another case is a duplicate",
  refuses(csv.replace("2,syn-eth,", "2,SYN-BTC,"), /coingecko_id/), "id case");
for (const at of ["yesterday", "2026-01-01", "2026-02-30T00:00:00Z", "2026-01-01T00:00:00+02:00"]) {
  check(`reject retrieval time ${at}`, refuses(csv.replace(T, at), /retrieved_at_utc/), at);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
