// Peer comparison (#219): the demo peer groups and the source adapter's
// compare() and peers(). The adapter decides whether a set of assets is
// comparable like for like; the page only shows the verdict. These checks pin
// each comparability rule to a fixture case so a regression flips a check.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(root, "assets/fixtures/research");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const read = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8"));

const latest = ["fungible", "rwa"].flatMap((c) => read(`rankings-${c}-2026-12-01.json`).rows);
const id = (sym) => latest.find((r) => r.symbol === sym && !/Bridged/.test(r.name)).asset_id;
const groups = read("peer-groups.json");
const assetFiles = fs.readdirSync(path.join(FIX, "assets"));

// ── Fixture ─────────────────────────────────────────────────────────────────
check("peer groups carry a freshness budget in hours", Number.isFinite(groups.freshness_budget_hours) && groups.freshness_budget_hours > 0);
check("every peer group member has a detail file", groups.groups.every((g) => g.members.every((m) => assetFiles.includes(m + ".json"))));
check("no asset sits in two peer groups", (() => {
  const all = groups.groups.flatMap((g) => g.members);
  return new Set(all).size === all.length;
})());
check("every peer group names a definition and a model family", groups.groups.every((g) => g.name && g.definition && g.model_family));

// ── Adapter ─────────────────────────────────────────────────────────────────
let fail = false;
const sandbox = { window: {}, URLSearchParams, fetch: async (url) => {
  const f = path.join(root, url.replace(/^\//, "").replace(/\?.*$/, ""));
  if (fail) return { ok: false, status: 503, json: async () => ({}) };
  if (!fs.existsSync(f)) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(f, "utf8")) };
} };
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/research-source.js"), "utf8"), sandbox);
const SRC = sandbox.window.DefiResearchSource;
const checkOf = (r, key) => r.comparability.checks.find((c) => c.key === key);

let r = await SRC.compare([id("AUR"), id("HLC")]);
check("true peers (AUR, HLC): comparable, every check passes", r.ok && r.demo && r.comparability.comparable &&
  r.comparability.checks.length === 4 && r.comparability.checks.every((c) => c.ok), r.comparability);
check("subjects keep the order they were asked in", r.subjects.map((s) => s.asset_id).join() === [id("AUR"), id("HLC")].join());
check("each dimension carries its unit and direction", r.subjects[0].dimensions.every((d) => d.unit && d.direction === "higher_is_more_risk"));

r = await SRC.compare([id("HLC"), id("AUR")]);
check("reversed request, reversed order (no ranking applied)", r.subjects.map((s) => s.symbol).join() === "HLC,AUR");

r = await SRC.compare([id("AUR"), id("HLC"), id("KUSD")]);
check("different peer groups (AUR, HLC, KUSD): not comparable, peer_group fails with each group named",
  !r.comparability.comparable && !checkOf(r, "peer_group").ok && /USD stablecoins/.test(checkOf(r, "peer_group").detail), checkOf(r, "peer_group"));

r = await SRC.compare([id("AUR"), id("FLX")]);
check("model check with a withheld asset: says assessed, names the asset without an overall rating",
  !/rated under/i.test(checkOf(r, "model_version").detail) && /No overall rating for FLX\./.test(checkOf(r, "model_version").detail), checkOf(r, "model_version"));

r = await SRC.compare([id("AUR"), id("BSL")]);
check("mixed model versions (AUR, BSL): model_version fails and names both versions",
  !r.comparability.comparable && !checkOf(r, "model_version").ok && checkOf(r, "peer_group").ok &&
  /asset-2026\.11-demo/.test(checkOf(r, "model_version").detail), checkOf(r, "model_version"));

r = await SRC.compare([id("TBL26"), id("AGN"), id("TWC")]);
check("ratings dated apart (TBL26, AGN, TWC): as_of_spread fails", !r.comparability.comparable && !checkOf(r, "as_of_spread").ok &&
  checkOf(r, "peer_group").ok, r.comparability);

// Real-world assets are ranked in their own list, by value at the issuer's NAV (#171).
check("compare: each asset says what its own list is ordered by", r.subjects.map((x) => (x.measure || {}).key || "cap").join() === "cap,rwa_nav_value,rwa_nav_value", r.subjects.map((x) => x.measure));
{
  const t = await SRC.tokens(), nft = read("rankings-nft-2026-12-01.json").rows;
  check("tokens(): every row of both token lists once, and no NFT collection", t.ok && t.rows.length === latest.length && new Set(t.rows.map((x) => x.asset_id)).size === latest.length &&
    !t.rows.some((x) => nft.some((n) => n.asset_id === x.asset_id)), t.rows.length);
  const pr = await SRC.peers(id("TBL26"));
  check("peers: a group that spans both lists finds the members ranked elsewhere", pr.ok && ["AGN", "TWC"].every((s) => pr.peers.some((x) => x.asset_id === id(s))), pr.peers.map((x) => x.symbol));
}

r = await SRC.compare([id("AUR"), id("CVO")]);
check("an asset without a peer group (CVO): peer_group fails and says so", !checkOf(r, "peer_group").ok && /has no peer group/.test(checkOf(r, "peer_group").detail));

r = await SRC.compare([id("AUR"), id("AUR"), id("HLC")]);
check("duplicate identifiers collapse", r.subjects.length === 2);

const five = ["AUR", "HLC", "ORY", "QLN", "PLD"].map(id);
r = await SRC.compare(five);
check("more than MAX_COMPARE: first four kept, the rest reported as trimmed",
  SRC.MAX_COMPARE === 4 && r.subjects.length === 4 && r.trimmed.length === 1 && r.trimmed[0] === five[4]);

r = await SRC.compare([id("AUR"), "ast_00000000000000000000000000"]);
check("an unknown identifier is a not_found subject, never silently dropped",
  r.subjects.length === 2 && r.subjects[1].status === "not_found" && r.comparability.checks.length === 0 && !r.comparability.comparable);

const tomb = assetFiles.map((f) => read("assets/" + f)).find((d) => d.asset.lifecycle.status === "tombstoned");
r = await SRC.compare([id("AUR"), tomb.asset.asset_id]);
check("a tombstoned identifier is reported with its successor", r.subjects[1].status === "tombstoned" && r.subjects[1].lifecycle.successor_id);

r = await SRC.compare([id("AUR"), id("FLX")]);
const flx = r.subjects.find((s) => s.symbol === "FLX");
check("a withheld subject (FLX) carries no rating value and no dimension values",
  flx && flx.rating.value == null && flx.dimensions.every((d) => d.value == null), flx && flx.rating);

r = await SRC.compare([id("AUR"), id("HLC")], "2026-11-30");
check("as_of: the snapshots in force on that date", r.subjects.every((s) => String(s.snapshot_as_of || s.rating.as_of).startsWith("2026-11-2")), r.subjects.map((s) => s.rating.as_of));

let p = await SRC.peers(id("AUR"));
check("peers(AUR): its group, without itself, others listed separately",
  p.ok && p.status === "ok" && p.peer_group.id === "pg_demo_l1_native" && !p.peers.some((x) => x.asset_id === id("AUR")) &&
  p.peers.length === 10 && p.others.every((x) => !groups.groups[0].members.includes(x.asset_id)));
p = await SRC.peers(id("CVO"));
check("peers(CVO): no_peer_group, nothing invented", p.ok && p.status === "no_peer_group" && p.peers.length === 0 && p.peer_group === null);

fail = true;
r = await SRC.compare([id("AUR"), id("HLC")]);
check("load failure: unavailable", !r.ok && r.reason === "unavailable", r);
p = await SRC.peers(id("AUR"));
check("peers load failure: unavailable", !p.ok && p.reason === "unavailable", p);
fail = false;

// ── Page script ─────────────────────────────────────────────────────────────
const page = fs.readFileSync(path.join(root, "assets/js/research-compare.js"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
check("research-compare.js reads data only through DefiResearchSource", !/fetch\(/.test(page));
check("research-compare.js does not sort subjects", !/subjects[^;\n]*\.sort\(/.test(page));
const copy = fs.readFileSync(path.join(root, "assets/js/research-compare.js"), "utf8") + fs.readFileSync(path.join(root, "research/compare/index.html"), "utf8");
check("no winner language in the compare copy", !/\b(winner|best|safest|safer|better|wins?)\b/i.test(copy.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(/{%-?\s*comment\s*-?%}[\s\S]*?{%-?\s*endcomment\s*-?%}/g, " ").replace(/\/\/.*$/gm, " ")),
  copy.match(/\b(winner|best|safest|safer|better|wins?)\b/gi));

console.log(failed ? `\n${failed} check(s) failed` : "\nall research compare checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
