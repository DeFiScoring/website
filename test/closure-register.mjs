// test/closure-register.mjs: the programme closure register cannot overstate what is finished.
// Offline. The committed register is checked as it is; each negative case changes one thing in a copy.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isClosable, isMet, load, MATRIX_PATH, missingClasses, OUTSIDE_CLASSES, problems, renderMatrix, stateDrift, summary } from "../scripts/closure-register.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { reg, lanes, read } = load(root);
let passed = 0, total = 0;
const check = (name, ok, detail = "") => { total++; if (ok) passed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`); };
const run = (r) => problems(r, { read, lanes, today: "2026-12-31" });
const changed = (fn) => { const r = structuredClone(reg); fn(r, (n) => r.issues.find((i) => i.issue === n)); return r; };
const refuses = (name, fn, want) => { const p = run(changed(fn)); check(name, p.some((x) => x.includes(want)), JSON.stringify(p.slice(0, 3))); };

const found = run(reg);
check("the committed register has no problem", found.length === 0, JSON.stringify(found.slice(0, 5)));
check("it covers the 49 assigned issues once each", reg.issues.length === 49 && new Set(reg.issues.map((i) => i.issue)).size === 49);
check("the committed Markdown matches the data", fs.readFileSync(path.join(root, MATRIX_PATH), "utf8") === renderMatrix(reg, lanes));
check("every unmet criterion has a next step", reg.issues.every((i) => i.criteria.every((c) => isMet(c) || (c.blockers.length && c.blockers.every((b) => b.next)))));
check("no parent with an open child is ready to close", [105, 546, 713, 715, 843].every((n) => !isClosable(reg.issues.find((i) => i.issue === n))));
check("only five owner decisions are recorded: #195, #528, #544, #545 and #802", (() => {
  const refs = new Set(reg.issues.flatMap((i) => i.criteria.flatMap((c) => c.have.filter((h) => h.class === "owner_decision").map((h) => h.ref))));
  return refs.size === 5 && ["docs/decisions/owner-packets.md", "docs/decisions/source-activation-packet.json", "docs/architecture/outside-compute.md", "docs/decisions/regulatory-perimeter.md", "docs/decisions/wallet-score-naming.md"].every((x) => refs.has(x));
})());
check("no device, participant, live, legal or human-review evidence is claimed", reg.issues.every((i) => i.criteria.every((c) => c.have.every((h) => h.class === "owner_decision" || !OUTSIDE_CLASSES[h.class]))));

const device = { needs: ["physical_device"], have: [{ class: "emulated_browser", ref: "x" }], blockers: [] };
check("an emulated browser does not count as a device", missingClasses(device)[0] === "physical_device" && !isMet(device));
check("a criterion that needs nothing is not met", !isMet({ needs: [], have: [], blockers: [] }));

const unscoped = changed((r, i) => { delete i(797).scope_open; });
check("control: #797 has every criterion met", unscoped.issues.find((i) => i.issue === 797).criteria.every(isMet) && isClosable(unscoped.issues.find((i) => i.issue === 797)));
check("scope that no criterion covers keeps an issue open", !isClosable(reg.issues.find((i) => i.issue === 797)) && !summary(reg).closable.includes(797));
check("...and the page says what is left", /\*\*Open scope, not covered by a criterion:\*\* The Worker serves \/v2 with invented data only/.test(renderMatrix(reg, lanes)) && renderMatrix(reg, lanes).includes("Open: criteria met, scope left"));
refuses("open scope without a next step", (r, i) => { i(797).scope_open[0].next = ""; }, "open scope has no next");
refuses("an issue closed while scope is open", (r, i) => { i(797).github_state = "closed"; }, "does not support closure");

refuses("a missing issue", (r) => { r.issues.pop(); }, "do not match the assigned list");
refuses("a duplicated issue", (r) => { r.issues.push(r.issues[0]); }, "do not match the assigned list");
refuses("a criterion without evidence needs", (r, i) => { i(720).criteria[0].needs = []; }, "names no evidence it needs");
refuses("an unknown evidence class", (r, i) => { i(720).criteria[0].have[0].class = "looks_fine"; }, "unknown evidence class");
refuses("a removed blocker on an unmet criterion", (r, i) => { i(742).criteria[0].blockers = []; }, "missing physical_device has no blocker");
refuses("unbuilt work offered as the reason no participant took part", (r, i) => { i(801).criteria[1].blockers[0].kind = "engineering"; }, "missing participants has no blocker");
refuses("a blocker without an owner", (r, i) => { i(539).criteria[0].blockers[0].owner = " "; }, "has no owner");
refuses("evidence at a path that does not exist", (r, i) => { i(720).criteria[0].have[0].ref = "test/none.cjs"; }, "evidence file not found");
refuses("evidence outside the repository", (r, i) => { i(720).criteria[0].have[0].ref = "../../etc/hostname"; }, "evidence file not found");
refuses("a document offered as a fixture test", (r, i) => { i(853).criteria[0].have[0].ref = "README.md"; }, "is not a test in test/manifest.json");
refuses("an owner decision without a date", (r, i) => { delete i(195).criteria[2].have[0].date; }, "needs a past date");
refuses("an owner decision dated in the future", (r, i) => { i(195).criteria[2].have[0].date = "2027-06-01"; }, "needs a past date");
refuses("an owner decision whose file has no such record", (r, i) => { i(539).criteria[0].have = [{ class: "owner_decision", ref: "docs/decisions/public-positioning.md", date: "2026-12-23", quote: "Option 2 approved" }]; }, "does not contain the quoted");
refuses("an issue closed with criteria unmet", (r, i) => { i(541).github_state = "closed"; }, "does not support closure");
refuses("a parent closed over an open child", (r, i) => { const x = i(546); x.github_state = "closed"; for (const c of x.criteria) { c.needs = ["record"]; c.have = [{ class: "record", ref: "README.md" }]; c.blockers = []; } }, "does not support closure");
refuses("a decision both on file and blocking without saying what is missing", (r, i) => { delete i(546).criteria[1].blockers[0].partial; }, "both on file and blocking");

const states = new Map(reg.issues.flatMap((i) => [[i.issue, i.github_state], ...(i.children || []).map((n) => [n, (i.closed_children || []).includes(n) ? "closed" : "open"])]));
for (const i of reg.issues) states.set(i.issue, i.github_state);
check("matching states report no drift", stateDrift(reg, states).length === 0, JSON.stringify(stateDrift(reg, states).slice(0, 3)));
const stillOpen = reg.issues.find((i) => i.github_state === "open").issue;
states.set(stillOpen, "closed");
check("an issue closed on GitHub shows as drift", stateDrift(reg, states).some((d) => d.startsWith(`#${stillOpen}: recorded open, now closed`)));
check("a closed issue is not listed as ready to close", summary(reg).closable.every((n) => reg.issues.find((i) => i.issue === n).github_state === "open"));
states.delete(541);
check("an unlisted issue shows as drift", stateDrift(reg, states).some((d) => d.startsWith("#541") && d.endsWith("not listed")));
const slashed = changed((r, i) => { i(720).criteria[0].text = "a \\| b"; });
check("a backslash before a pipe cannot open a new table column", renderMatrix(slashed, lanes).includes("| 1 | a \\\\\\| b |"));
check("the summary counts what the issues hold", summary(reg).criteria === reg.issues.reduce((n, i) => n + i.criteria.length, 0));

console.log(`\nclosure-register: ${passed}/${total} passed`);
process.exitCode = passed === total ? 0 : 1;
