// View model of /dashboard/portfolios/ (#845, #847, #1024). Pure, no network.
// The page itself runs in test/portfolios-browser.mjs.
// Standalone: node --import ./test/lib/net-guard.mjs test/portfolios-page.mjs
import * as V from "../assets/js/pro/portfolios-view.js";
import { CHAINS } from "../worker/lib/chains.js";
import { OUTCOMES } from "../worker/lib/portfolio-cutoff.js";
import { world, W, acct } from "./lib/portfolios-world.mjs";

const results = [];
function check(name, cond, detail) { results.push(!!cond); console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700))); }

check("the page offers exactly the networks the Worker can read", JSON.stringify(V.NETWORKS) === JSON.stringify(CHAINS.map((c) => [c.chainId, c.name])), V.NETWORKS);

/* addresses */
const read = (t) => V.readAddress(t);
check("an address is read in any letter case, with spaces or a chain prefix", read(` eth:${W("Ab").toUpperCase().replace("0X", "0x")} `).address === W("ab") && read(W("ab")).ok, read(` eth:${W("AB")} `));
check("a private key or a recovery phrase is refused as a secret, and not repeated back", ["0x" + "7".repeat(64), "7".repeat(64), Array(12).fill("word").join(" ")].every((s) => read(s).secret && !read(s).reason.includes(s)));
check("a name, another network's address, a short address and nothing each say why", /not looked up/.test(read("treasury.example.eth").reason) && /not supported yet/.test(read("bc1q" + "a".repeat(38)).reason) && /not supported yet/.test(read("A".repeat(44)).reason) && /40 letters/.test(read("0x1234").reason) && /Enter/.test(read("  ").reason));

/* choices */
const cap = { linked: { used: 2, limit: 3, wallets: [{ wallet: W("a1") }, { wallet: W("a2") }] }, watched: { used: 12, limit: 50, wallets: [{ wallet: W("a2") }, { wallet: W("d1") }] } };
const members = [{ account_id: acct("a1"), source: "linked", included: true, monitored: true, role: "primary_login" }];
const rows = V.choices(cap, members, 1);
check("a wallet that is linked and watched is offered once, as linked", rows.map((r) => r.source).join() === "linked,linked,watched", rows);
check("a wallet is taken on one network and free on another", rows[0].member && !V.choices(cap, members, 10)[0].member);
check("nothing is ticked unless the person ticked it; a member cannot be ticked", !/checked/.test(V.choicesHtml(rows)) && !/checked/.test(V.choicesHtml(rows, new Set([W("a1")]))) && (V.choicesHtml(rows, new Set([W("d1")])).match(/checked/g) || []).length === 1);
check("linked and watched limits are shown apart", V.capacityLine(cap) === "Linked 2 of 3 · Watched 12 of 50", V.capacityLine(cap));
check("limits that could not be read are said to be so, not shown as zero", /could not be read/.test(V.capacityLine(null)));

/* rows */
const unsupported = { account_id: "eip155:99999:" + W("d1"), source: "watched", included: true, monitored: true, role: "member" };
const imported = { account_id: acct("d2"), source: "imported", included: true, monitored: false, role: "member" };
const table = V.membersHtml([...members, unsupported, imported], { [W("a1")]: "<img src=x>" });
check("a wallet on a network that cannot be read stays listed, with the reason", /Network 99999/.test(table) && /network is not supported yet/.test(table) && /came from a file/.test(table));
check("the sign-in wallet has no remove button; the others do", (table.match(/data-act="remove"/g) || []).length === 2);
check("a label is text, never markup", !/<img/.test(table) && /&lt;img/.test(table));
check("buttons name the wallet and the network they act on", /aria-label="Pause: &lt;img src=x&gt; on Ethereum"/.test(table) || /aria-label="Pause: [^"]*on Ethereum"/.test(table));
const rm = V.impact("remove", { member: { ...members[0], source: "linked" } });
check("a removal says what stops, what is kept, and that nothing is unlinked", /stops being read/.test(rm.lines[0]) && /history stays/.test(rm.lines[1]) && /stays linked/.test(rm.lines[2]), rm);
const del = V.impact("delete", { members, jobs: [1, 2], name: "Main" });
check("a deletion counts what goes and says it cannot be undone", /1 wallet and 2 snapshots/.test(del.lines[0]) && /cannot be undone/.test(del.lines[0]), del);
check("no choice is asked for unless the plan needs one", V.capacityReview(cap) === "" && /Your plan covers 1 linked wallet\. You have 2/.test(V.capacityReview({ ...cap, linked: { ...cap.linked, limit: 1 }, selection_required: true })));

/* snapshots, from the real store */
{
  const w = world(), id = await w.make("Main", [["a1", "linked"], ["d1", "watched", 10]]);
  const job = (await w.json("POST", `/api/v1/portfolios/${id}/snapshots`, "{}")).body;
  const html = V.snapshotHtml(job);
  check("a snapshot nobody has read says so and shows no figure", /Nothing has been read/.test(html) && /needs 2 sources/.test(html) && !/complete/i.test(html), html);
  const t = Date.parse(job.job.cutoff) - 1000;
  const reads = (rowsA) => [{ kind: "wallet", key: acct("a1"), chain: "eip155:1", outcome: "ok", observed_at: t, input_hash: "h1", rows: rowsA }];
  await w.views.sealJob(job.job.job_id, reads([]));
  const get = async () => (await w.json("GET", `/api/v1/portfolios/${id}/snapshots/${job.job.job_id}`)).body;
  const part = V.snapshotHtml(await get());
  check("an empty wallet is nothing held; an unread one is not read; the whole is partial", /0xa1a1…a1a1 on Ethereum: nothing held/.test(part) && /0xd1d1…d1d1 on Optimism: not read/.test(part) && /Partial/.test(part) && /not a complete picture/.test(part), part);
  await w.json("POST", `/api/v1/portfolios/${id}/members`, JSON.stringify({ op: "remove", chain: 10, address: W("d1") }), { ifMatch: '"2"' });
  check("a snapshot made before a change says the wallets have changed since", /data-changed/.test(V.snapshotHtml(await get())));
}
check("every reason a read can fail has words", OUTCOMES.filter((o) => o !== "ok").every((o) => { const h = V.snapshotHtml({ job: { state: "sealed", cutoff: "2026-06-01T00:00:00Z", job_id: "j" }, view: { status: "partial", missing: [{ kind: "wallet", key: acct("a1"), reason: o }], partitions: [] } }); return /(not read|the read failed|network not supported yet|read after the cutoff)\.</.test(h); }));
check("a rejected snapshot shows no holding", !/holding/.test(V.snapshotHtml({ job: { state: "sealed", cutoff: "2026-06-01T00:00:00Z", job_id: "j" }, view: { status: "rejected", partitions: null, missing: [] } })));

/* refusals */
check("a lost request does not claim nothing happened; a stale one says nothing was saved", /as far as this page knows/.test(V.refusalText({ status: 0 })) && /Nothing was saved/.test(V.refusalText({ status: 409, body: { error: "stale_version" } })));
check("an unknown refusal shows no internal code", !/zz_internal/.test(V.refusalText({ status: 400, body: { error: "zz_internal" } })));

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
