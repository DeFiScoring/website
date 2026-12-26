// The approvals page never reads as "all clear" when a read failed, and says
// how far back it looked. The wallet provider and contracts are invented.
// Standalone: node test/approvals-checker.mjs
import fs from "node:fs";
import vm from "node:vm";

const src = fs.readFileSync(new URL("../assets/js/approvals-checker.js", import.meta.url), "utf8");
const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + String(detail).slice(0, 500))); };
const OWNER = "0x" + "a".repeat(40), OTHER = "0x" + "b".repeat(40), TOKEN = "0x" + "1".repeat(40), SPENDER = "0x" + "2".repeat(40);
const topic = (a) => "0x" + "0".repeat(24) + a.slice(2);
const approval = { address: TOKEN, topics: ["0xt", topic(OWNER), topic(SPENDER)], blockNumber: 199_000 };

async function page({ selected, getLogs = async () => [], allowance = async () => 5_000_000n, decimals = async () => 6n } = {}) {
  const root = { innerHTML: "" }, on = {}, sent = [], asked = [];
  const document = { readyState: "complete", getElementById: (id) => (id === "approvals-checker-container" ? root : null), addEventListener: (t, f) => { on[t] = f; } };
  const window = { ethereum: {}, DefiWallet: { address: OWNER, selectedProvider: selected }, DefiIntel: { log: (...a) => sent.push(a) }, ethers: {
    BrowserProvider: class { constructor(w) { asked.push(w); } getNetwork = async () => ({ chainId: 1n }); getBlockNumber = async () => 200_000; getLogs = getLogs; },
    Contract: class { symbol = async () => "TST"; name = async () => "Test token"; decimals = decimals; allowance = allowance; },
  } };
  vm.runInNewContext(src, { window, document, console: { warn() {} } });
  const settle = async () => { for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r)); };
  await settle();
  return { root, on, window, sent, asked, settle, text: () => root.innerHTML.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") };
}
const fail = async () => { throw new Error("rpc down"); };
const CLEAR = /no live approvals|all current allowances|no active approvals/i;
const firstOnly = () => { let n = 0; return async () => (n++ ? [] : [approval]); };

let p = await page({ getLogs: fail });
check("every range failed: incomplete, never all clear", /scan is incomplete/.test(p.text()) && /10 of 10 block ranges/.test(p.text()) && !CLEAR.test(p.text()), p.text());
check("an incomplete scan is not counted in the statistics", p.sent.length === 0, p.sent);
let n = 0;
p = await page({ getLogs: async () => { if (n++ === 3) throw new Error("x"); return []; } });
check("one range failed: still incomplete", /1 of 10 block ranges/.test(p.text()) && !CLEAR.test(p.text()), p.text());
p = await page({ getLogs: firstOnly(), allowance: fail });
check("the allowance could not be read: incomplete, never all clear", /1 of 1 allowances could not be read/.test(p.text()) && !CLEAR.test(p.text()), p.text());
p = await page();
check("a complete scan with nothing found names the period and says older approvals are not checked", /last ~90,000 blocks/.test(p.text()) && /before that are not checked/.test(p.text()) && !/incomplete/.test(p.text()) && !/no live approvals to revoke/.test(p.text()) && p.root.innerHTML.includes(`revoke.cash/address/${OWNER}?chainId=1`), p.text());
p = await page({ getLogs: firstOnly() });
check("an approval is listed with its amount", /5 TST/.test(p.text()) && !/incomplete/.test(p.text()) && /before that are not checked/.test(p.text()) && p.sent.length === 1, p.text());
n = 0;
p = await page({ getLogs: async () => { if (n++ === 1) throw new Error("x"); return n === 1 ? [approval] : []; } });
check("an approval is listed beside the warning when another range failed", /5 TST/.test(p.text()) && /incomplete/.test(p.text()), p.text());
p = await page({ getLogs: firstOnly(), decimals: fail });
check("unknown decimals: no guessed amount", /Amount not readable/.test(p.text()) && !/0\.0001/.test(p.text()), p.text());
p = await page({ getLogs: async () => [{ ...approval, topics: [...approval.topics, "0x1"] }], allowance: fail });
check("an NFT approval is not reported as a failed allowance", !/incomplete/.test(p.text()), p.text());
check("an NFT approval is said to be unchecked, never cleared", /10 NFT approvals were seen and not checked/.test(p.text()) && !/None of them still allows spending/.test(p.text()) && !CLEAR.test(p.text()), p.text());
p = await page({ getLogs: async () => [{ ...approval, topics: approval.topics.slice(0, 2) }] });
check("an approval event in a form this page cannot read makes the scan incomplete", /10 of 10 approval events could not be read/.test(p.text()) && /incomplete/.test(p.text()) && !CLEAR.test(p.text()) && p.sent.length === 0, p.text());
p = await page({ getLogs: firstOnly(), allowance: async () => (1n << 96n) - 1n });
check("the largest amount a 96-bit token can store is unlimited", /∞/.test(p.text()) && p.sent[0][1].metadata.unlimitedApprovals === 1, p.text());
{ const mine = { mine: true }; p = await page({ selected: mine }); check("the scan reads through the wallet the person connected", p.asked.length > 0 && p.asked.every((w) => w === mine), p.asked); }
{
  let release; const gate = new Promise((r) => { release = r; });
  let slow = true;
  const q = await page({ getLogs: async () => { if (slow) { await gate; return [approval]; } return []; } });
  slow = false; q.window.DefiWallet.address = OTHER; q.on["defi:wallet-changed"](); await q.settle();
  release(); await q.settle();
  check("a scan for the previous account never replaces the new account's result", q.root.innerHTML.includes(OTHER) && !q.root.innerHTML.includes(OWNER) && !/5 TST/.test(q.text()), q.text());
  q.window.DefiWallet.address = null; q.on["defi:wallet-changed"]();
  check("disconnecting clears the result", /Connect a wallet/.test(q.text()) && !q.root.innerHTML.includes(OTHER), q.text());
}
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
