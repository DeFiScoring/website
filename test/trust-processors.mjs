// Processor list against the code (#541): scripts/trust-hosts.mjs.
//
// The live tree must have no drift: every host in worker/ and the CSP maps to
// a processors.json row or a listed non-processor, and nothing listed is
// stale. Synthetic fixtures prove the check names an unlisted host, a stale
// host, a duplicate and a reason-less exclusion.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drift, scan, hostsInText, hostsInCsp } from "../scripts/trust-hosts.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log("  PASS  " + name); }
  else { failed++; console.log("  FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}
const doc = JSON.parse(readFileSync(path.join(ROOT, "docs/trust/processors.json"), "utf8"));

// Parsing.
const t = hostsInText("fetch('https://api.example.test/v1'); const u = `https://${net}.g.alchemy.com/v2/${k}`; // see http://docs.example.org/x");
ok("text: literal hosts found, template suffix kept as a wildcard",
  t.has("api.example.test") && t.has("*.g.alchemy.com") && t.has("docs.example.org") && t.size === 3, [...t]);
const c = hostsInCsp("default-src 'self'; script-src 'self' https://cdn.example.net; connect-src 'self' https://api.example.test wss:");
ok("csp: https origins found, keywords and wss: ignored", c.has("cdn.example.net") && c.has("api.example.test") && c.size === 2, [...c]);

// Synthetic fixture: one row, one exclusion.
const fx = {
  processors: [{ name: "Example API", hosts: ["api.example.test", "*.g.alchemy.com"], owner_attested: null }],
  not_processors: [{ hosts: ["docs.example.org"], reason: "documentation link" }],
};
const found = (...hs) => new Map(hs.map((h) => [h, ["fixture.js"]]));
ok("fixture: exact match, wildcard match and exclusion all covered",
  drift(fx, found("api.example.test", "eth-mainnet.g.alchemy.com", "*.g.alchemy.com", "docs.example.org")).ok);
const un = drift(fx, found("api.example.test", "*.g.alchemy.com", "docs.example.org", "tracker.example.com"));
ok("fixture: an unlisted host fails and is named with where it was found",
  !un.ok && un.problems.some((p) => p.kind === "unlisted" && p.host === "tracker.example.com" && p.where[0] === "fixture.js"), un.problems);
const st = drift(fx, found("*.g.alchemy.com", "docs.example.org"));
ok("fixture: a listed host the code no longer names is stale, with its row",
  !st.ok && st.problems.some((p) => p.kind === "stale" && p.host === "api.example.test" && p.row === "Example API"), st.problems);
const dup = drift({ ...fx, not_processors: [{ hosts: ["api.example.test"], reason: "x" }] }, found("api.example.test", "*.g.alchemy.com"));
ok("fixture: a host in two places is a duplicate", dup.problems.some((p) => p.kind === "duplicate" && p.host === "api.example.test"), dup.problems);
const nr = drift({ ...fx, not_processors: [{ hosts: ["docs.example.org"] }] }, found("api.example.test", "*.g.alchemy.com", "docs.example.org"));
ok("fixture: an exclusion without a reason fails", nr.problems.some((p) => p.kind === "not-processor-without-reason"), nr.problems);
const nh = drift({ processors: [{ name: "No hosts" }] }, new Map());
ok("fixture: a row without a hosts array fails", nh.problems.some((p) => p.kind === "row-without-hosts" && p.row === "No hosts"), nh.problems);
ok("fixture: a wildcard does not cover the bare apex", !drift({ processors: [{ name: "W", hosts: ["*.example.test"] }] }, found("example.test")).ok);

// Live tree.
const live = drift(doc, await scan());
ok("live: every host in worker/ and the CSP maps to a row or a listed non-processor; nothing stale",
  live.ok, live.problems);
ok("live: the scan found the CSP origins and the Worker's provider hosts",
  live.found > 40, live.found);

// Draft discipline: nothing is attested by this check.
ok("rows: every row has hosts, in_privacy_policy and owner_attested fields",
  doc.processors.every((r) => Array.isArray(r.hosts) && "in_privacy_policy" in r && "owner_attested" in r));
const added = ["GitHub (issue reports)", "Telegram", "Google Fonts", "jsDelivr", "unpkg", "Public RPC providers (browser)"];
ok("rows: the 2026-12-17 additions are present, unattested and not claimed by privacy.md",
  added.every((n) => { const r = doc.processors.find((x) => x.name === n); return r && r.owner_attested === null && r.in_privacy_policy === false; }));
ok("status: still a draft", /^draft/.test(doc.status));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
