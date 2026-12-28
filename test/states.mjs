// Shared data states (#138): assets/js/state.js against docs/state-vocabulary.md.
//
// The point of the vocabulary is that an outage never reads as a zero, so the
// checks here are mostly about what must NOT be printed: no 0, $0 or score for
// a state that forbids figures, whatever value the caller passes in.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Loaded the way a page loads it: a classic script that sets window.DefiStatus.
// The dashboard already owns window.DefiState (the connected wallet, set by
// assets/js/dashboard.js), so the sandbox starts with one to prove this file
// leaves it alone.
const walletState = { wallet: "0x1111111111111111111111111111111111111111" };
const sandbox = { window: { DefiState: walletState } };
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/state.js"), "utf8"), sandbox);
const S = sandbox.window.DefiStatus;

let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

check("loading state.js leaves the dashboard's window.DefiState (wallet) untouched",
  sandbox.window.DefiState === walletState && sandbox.window.DefiState.wallet === walletState.wallet);

// ── Vocabulary: the document and the code list the same states ─────────────
const doc = fs.readFileSync(path.join(root, "docs/state-vocabulary.md"), "utf8");
const docRows = [...doc.matchAll(/^\| `([a-z_-]+)` \| ([^|]+) \| ([^|]+) \| (\w+) \| (yes|no) \| (yes|no) \| (\w+) \|/gm)]
  .map((m) => ({ key: m[1], label: m[2].trim(), icon: m[3].trim(), tone: m[4], figures: m[5] === "yes", usable: m[6] === "yes", announce: m[7] }));
const codeKeys = Object.keys(S.STATES);
check("vocabulary document lists states", docRows.length >= 10, docRows.length);
check("every state in the code is documented", codeKeys.every((k) => docRows.some((r) => r.key === k)),
  codeKeys.filter((k) => !docRows.some((r) => r.key === k)));
check("every documented state exists in the code", docRows.every((r) => codeKeys.includes(r.key)),
  docRows.filter((r) => !codeKeys.includes(r.key)).map((r) => r.key));
for (const r of docRows) {
  const s = S.STATES[r.key];
  if (!s) continue;
  check(`'${r.key}' label, symbol, tone, figures, usable and announce agree with the document`,
    s.label === r.label && s.icon === r.icon && s.tone === r.tone && s.figures === r.figures && s.usable === r.usable && s.announce === r.announce,
    { code: s, doc: r });
}
const REQUIRED = ["loading", "empty", "observed_zero", "stale", "partial", "unavailable", "insufficient", "demo", "error", "signed-out", "tier-limited"];
check("the states named in #138 scope 1 all exist", REQUIRED.every((k) => k in S.STATES), REQUIRED.filter((k) => !(k in S.STATES)));
for (const [k, s] of Object.entries(S.STATES)) {
  check(`'${k}' has a text label, a symbol and a sentence (never colour alone)`, s.label && s.icon && s.sentence && s.tone, s);
}
check("labels are distinct, so two states never read the same",
  new Set(codeKeys.map((k) => S.STATES[k].label)).size === codeKeys.length);

// ── Alignment with the #119 data-status contract ───────────────────────────
// Pinned copy of worker/lib/data-status.js at status_version "1". Once that
// module is on this branch the checks below compare against it directly, so
// a contract change (a new word, a renamed one, a USABLE change) fails here.
const PINNED = {
  version: "1",
  statuses: ["observed", "observed_zero", "stale", "partial", "unavailable", "insufficient", "unpriced", "demo", "conflicting"],
  usable: ["observed", "observed_zero", "stale", "partial"],
};
const modPath = path.join(root, "worker/lib/data-status.js");
let contract = PINNED, source = "pinned copy (worker/lib/data-status.js not on this branch yet)";
if (fs.existsSync(modPath)) {
  const m = await import(modPath);
  contract = { version: m.STATUS_VERSION, statuses: [...m.STATUSES], usable: [...m.USABLE] };
  source = "worker/lib/data-status.js";
}
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
console.log(`      (contract source: ${source})`);
check("status_version matches the contract", S.STATUS_VERSION === contract.version, { ours: S.STATUS_VERSION, contract: contract.version });
check("DATA_STATUSES is exactly the contract's word list", same(S.DATA_STATUSES, contract.statuses), { ours: S.DATA_STATUSES, contract: contract.statuses });
check("USABLE is exactly the contract's usable list", same(S.USABLE, contract.usable), { ours: S.USABLE, contract: contract.usable });
check("every contract word except observed is a state under the same spelling",
  contract.statuses.filter((w) => w !== "observed").every((w) => w in S.STATES), contract.statuses.filter((w) => w !== "observed" && !(w in S.STATES)));
for (const w of contract.statuses) {
  check(`isUsable('${w}') agrees with the contract`, S.isUsable(w === "observed" ? null : w) === contract.usable.includes(w));
}
check("display-only states are never usable as data, except no-holdings (an observed empty scan)",
  ["loading", "empty", "withheld", "error", "signed-out", "tier-limited"].every((k) => !S.STATES[k].usable) && S.STATES["no-holdings"].usable);
check("demo figures may be shown but never added to a real total", S.STATES.demo.figures === true && S.isUsable("demo") === false);
check("conflicting shows no single figure", S.figure(5, "conflicting") === "Sources disagree");
check("fromStatus('observed') shows the figure", S.fromStatus("observed") === null);
check("fromStatus passes every other word through", contract.statuses.filter((w) => w !== "observed").every((w) => S.fromStatus(w) === w));
check("fromStatus reads a value object", S.fromStatus({ status: "unavailable", value: null, reason: "tvl_missing" }) === "unavailable");
check("fromStatus: a word outside the contract is an error, never a figure", S.fromStatus("observed-zero") === "error" && S.fromStatus("ok") === "error" && S.fromStatus(undefined) === "error");
check("the hyphenated spelling is gone", !("observed-zero" in S.STATES));

// ── Figure guard ─────────────────────────────────────────────────────────────
const usd = (v) => "$" + v;
for (const k of ["unavailable", "insufficient", "withheld", "unpriced", "conflicting", "error", "loading"]) {
  const out = S.figure(0, k, usd);
  check(`figure(0, '${k}') prints the label, not $0`, out === S.STATES[k].label && !/\d/.test(out), out);
  const out2 = S.figure(712, k, usd);
  check(`figure(712, '${k}') does not leak the number`, !out2.includes("712"), out2);
}
check("observed_zero may print a real zero", S.figure(0, "observed_zero", usd) === "$0");
check("no state + null value reads Unavailable, not 0", S.figure(null, null, usd) === "Unavailable");
check("no state + NaN reads Unavailable", S.figure(NaN, null, usd) === "Unavailable");
check("no state + finite value is formatted", S.figure(12.5, null, usd) === "$12.5");
let threw = false;
try { S.figure(1, "made-up"); } catch { threw = true; }
check("an unknown state throws rather than rendering silently", threw);

// ── The four #138 scan fixtures ─────────────────────────────────────────────
const NAMES = ["Ethereum", "Optimism", "Arbitrum One", "Base", "Polygon"];
const chains = (failed) => NAMES.map((n, i) => i >= NAMES.length - failed
  ? { chainName: n, errors: [{ source: "erc20", message: "timeout" }] } : { chainName: n, tokens: [] });

const partial = S.fromScan({ chains: chains(2), positions: [{}, {}] });
check("2 of 5 chains failing maps to partial", partial.state === "partial", partial);
check("partial names the count: '2 of 5 chains unavailable'", partial.missing === "2 of 5 chains unavailable", partial);

const allFailed = S.fromScan({ chains: chains(5), total_value_usd: 0, positions: [] });
check("every chain failing maps to unavailable, not no-holdings", allFailed.state === "unavailable", allFailed);
const inPart = S.fromScan({ chains: chains(5), positions: [{}, {}] });
check("every chain failing in part, with tokens found, is partial and not unavailable", inPart.state === "partial" && inPart.missing === "No chain could be read in full", inPart);
const html = S.block(allFailed.state, { title: "Portfolio value", missing: allFailed.missing, since: "2026-12-01T09:00:00Z" });
check("unavailable block contains no $0", !html.includes("$0"), html);
check("unavailable block contains no monetary figure", !/\$\s?\d/.test(html), html);
check("unavailable block contains no 3-digit score", !/\b[3-8]\d\d\b/.test(html.replace(/datetime="[^"]*"|\d{4}-\d\d-\d\d \d\d:\d\d/g, "")), html);
check("unavailable block says it is not a zero", /not a zero/i.test(html));

const emptyWallet = S.fromScan({ chains: chains(0), positions: [] });
check("verified empty wallet maps to no-holdings", emptyWallet.state === "no-holdings", emptyWallet);
check("an answer with no chains at all is unavailable, not empty", S.fromScan({}).state === "unavailable");
check("a healthy scan with positions maps to no state", S.fromScan({ chains: chains(0), positions: [{}] }).state === null);
check("the legacy single `error` field counts as a failed chain",
  S.fromScan({ chains: [{ chainName: "Ethereum", error: "rpc down" }, { chainName: "Base" }], positions: [{}] }).state === "partial");

check("scored:false maps to insufficient", S.fromScore({ scored: false, score: 300 }) === "insufficient");
check("null score maps to insufficient", S.fromScore({ score: null }) === "insufficient");
check("no score answer maps to unavailable", S.fromScore(null) === "unavailable");
check("a real score maps to no state", S.fromScore({ score: 712, scored: true }) === null);

// ── Freshness: caller-supplied budget, no thresholds of its own ─────────────
const H = 3600e3;
check("older than budget is stale", S.freshness("2026-12-01T00:00:00Z", Date.parse("2026-12-01T03:00:00Z"), 2 * H) === "stale");
check("within budget is not stale", S.freshness("2026-12-01T00:00:00Z", Date.parse("2026-12-01T01:00:00Z"), 2 * H) === null);
check("no budget, no verdict", S.freshness("2026-12-01T00:00:00Z", Date.now(), undefined) === null);
check("unparseable as-of, no verdict", S.freshness("not a date", Date.now(), H) === null);

// ── Markup: labelled, escaped, dated ─────────────────────────────────────────
const b = S.block("partial", { title: "<img src=x onerror=alert(1)>", missing: "a & b", since: "2026-12-01T09:00:00Z",
  rely: "\"quoted\"", action: { label: "Retry", href: "javascript:alert(1)\" onclick=\"x" } });
check("block escapes caller text", !b.includes("<img") && b.includes("&lt;img") && b.includes("a &amp; b"), b);
check("block escapes the action href attribute", !b.includes('" onclick="'), b);
const link = S.block("signed-out", { action: { label: "Sign in", href: "/account/", primary: true } });
check("an action with an address is a link, the main one styled as a button", link.includes('<a href="/account/" class="defi-btn defi-btn--primary">Sign in</a>') &&
  S.block("partial", { action: { label: "Open", href: "/x/" } }).includes('<a href="/x/">Open</a>'), link);
const press = S.block("unavailable", { action: { label: "Try <again>", attr: "data-retry" } });
check("an action the page's script handles is a button with its hook", press.includes('<button type="button" class="defi-btn defi-btn--ghost" data-retry>Try &lt;again&gt;</button>'), press);
const refused = ["onclick=x", "data-x onclick", 'data-x"', "DATA-X", ""].filter((attr) => {
  try { return S.block("unavailable", { action: { label: "x", attr } }).includes("defi-state__action"); } catch (_) { return false; }
});
check("a hook that is not one data attribute never reaches the page", refused.length === 0, refused);
check("block prints since as UTC with a machine-readable time",
  b.includes("2026-12-01 09:00 UTC") && b.includes('datetime="2026-12-01T09:00:00.000Z"'), b);
check("block carries the visible label", b.includes("<strong>Partial</strong>"));
check("block symbol is hidden from assistive technology", /<span class="defi-state__icon" aria-hidden="true">/.test(b));
check("block carries missing and still-reliable lines", b.includes("Missing:") && b.includes("Still reliable:"));
const stale = S.block("stale", { since: "2026-11-29T09:00:00Z" });
check("stale dates its figure with 'As of'", stale.includes("As of:"), stale);
const badge = S.badge("unpriced");
check("badge has visible text, not only a colour", />\s*Unpriced<\/span>$/.test(badge), badge);
check("badge carries its sentence as a title", badge.includes('title="The quantity is known'), badge);
check("an invalid since is dropped rather than printed as Invalid Date", !S.block("stale", { since: "nope" }).includes("Invalid"));

// One line: what a reader must know is in the summary, which is always in view.
const l = S.line("partial", { title: "<b>Names</b>", detail: "3 of 30 <i>assets</i> have no rating.", more: "They stay <u>listed</u>.", rely: "Ranks & sizes." });
const [head, rest] = l.split("</summary>");
check("line: label, symbol, title and detail stand in the summary, the rest opens under it", l.startsWith("<details ") && l.includes('data-state="partial"') && head.includes("<strong>Partial</strong>") && head.includes("◐") &&
  head.includes("3 of 30") && !head.includes("Ranks") && !head.includes("They stay") && rest.includes("They stay") && rest.includes("Still reliable:"), l);
check("line escapes caller text", !/<[biu]>/.test(l) && l.includes("&lt;i&gt;assets") && l.includes("Ranks &amp; sizes."), l);
const plainLine = S.line("demo", {});
check("line with nothing more to say is not something to open, and falls back to the state's sentence", plainLine.startsWith("<div ") && !/details|summary/.test(plainLine) && plainLine.includes(S.STATES.demo.sentence), plainLine);
let badLine = false;
try { S.line("made-up", {}); } catch { badLine = true; }
check("line: an unknown state throws", badLine);

// The wallet overview's on-chain fallback (assets/js/defi-onchain.js) when
// every upstream fails: it must answer a partial snapshot, not throw. It used
// to return an undefined `prices` binding, so the fallback threw a
// ReferenceError whenever /api/portfolio was unavailable.
{
  const box = { console: { warn() {}, log() {}, info() {} }, URL, Date, Math, JSON, Promise, Error, Array, Object, String, Number };
  box.window = box;
  box.fetch = async () => ({ ok: false, status: 503, json: async () => ({ success: false, error: "unavailable" }) });
  vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/defi-onchain.js"), "utf8"), box);
  let snap = null, err = null;
  try { snap = await box.DefiOnchain.getWalletSnapshot("0x1111111111111111111111111111111111111111"); } catch (e) { err = String(e); }
  check("on-chain fallback with every upstream failing returns a snapshot instead of throwing", !err && !!snap, err);
  check("…and marks it partial, with no positions, rather than an empty observed wallet", !!snap && snap.partial === true && snap.positions.length === 0, snap && { partial: snap.partial, positions: snap.positions.length });
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall state checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
