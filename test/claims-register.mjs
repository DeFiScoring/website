// Claims register lint (#540). PROPOSED, pending owner approval of
// docs/claims-policy.md. Every match of a claim-class pattern in a published
// file must be registered with a disposition (docs/claims-register.json),
// exemptions expire, and counts are pinned so new claims fail.
//
// Fixtures are inline and synthetic. test/claims.mjs is unchanged: its
// assertions stay as they are, and this suite adds the derived walk.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publishedFiles, lintRegister, findHits, compileClasses, configExcludes, DISPOSITIONS } from "./lib/claims-lint.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const REG = JSON.parse(fs.readFileSync(path.join(root, "docs/claims-register.json"), "utf8"));
const CLASSES = REG.classes;
const POLICY = fs.readFileSync(path.join(root, "docs/claims-policy.md"), "utf8");
const TODAY = new Date().toISOString().slice(0, 10);

/* ---------- the register and the policy agree ---------- */
const CLASS_NAMES = ["immediacy", "probability", "credit_rating", "ai_quality", "grade_audit", "compliance",
  "coverage", "customer_count", "uptime", "certification", "safety_guarantee"];
check("register lists the eleven policy classes", JSON.stringify(Object.keys(CLASSES)) === JSON.stringify(CLASS_NAMES), Object.keys(CLASSES));
check("every class names the evidence it needs", Object.values(CLASSES).every((c) => typeof c.evidence_needed === "string" && c.evidence_needed.length > 20));
check("every class pattern compiles", (() => { try { compileClasses(CLASSES); return true; } catch { return false; } })());
check("the policy names every class", CLASS_NAMES.every((c) => POLICY.includes("`" + c + "`")), CLASS_NAMES.filter((c) => !POLICY.includes("`" + c + "`")));
check("the policy names every disposition", Object.keys(DISPOSITIONS).every((d) => POLICY.includes("`" + d + "`")));
check("the policy states the experiment rule", /experiment rule/i.test(POLICY) && /risk disclosures/i.test(POLICY) && /data-status labels/i.test(POLICY));
check("the policy states the statistics rule", /statistics rule/i.test(POLICY) && /as-of/i.test(POLICY) && /caveat/i.test(POLICY));
check("the register says it is a proposal until the owner approves it", /PROPOSED/.test(REG.status) && /PROPOSED/.test(POLICY));

/* ---------- fixtures ---------- */
const PHRASES = {
  immediacy: "Scores update in real-time.",
  probability: "The band shows the probability of default.",
  credit_rating: "Your DeFi FICO.",
  ai_quality: "Our AI-powered engine.",
  grade_audit: "Institutional-grade analytics.",
  compliance: "Fully GDPR-compliant reporting.",
  coverage: "We cover 500+ protocols.",
  customer_count: "Trusted by funds worldwide.",
  uptime: "Backed by 99.9% uptime.",
  certification: "We are SOC 2 certified.",
  safety_guarantee: "A risk-free yield.",
};
const fixtureLint = (files, entries = [], today = "2026-12-15") =>
  lintRegister({ classes: CLASSES, entries }, Object.keys(files), (f) => files[f], { today });

{
  const clean = fixtureLint({ "clean.html": "<h1>Wallet score</h1><p>A score from 300 to 850, with the data status of each input.</p>" });
  check("fixture: a clean page passes", clean.problems.length === 0, clean.problems);

  const page = Object.values(PHRASES).join("\n");
  const r = fixtureLint({ "all.html": page });
  const byClass = Object.fromEntries(CLASS_NAMES.map((c) => [c, r.problems.filter((p) => p.startsWith(`unregistered ${c} `)).length]));
  check("fixture: one phrase per class fails exactly once per class", CLASS_NAMES.every((c) => byClass[c] === 1) && r.problems.length === CLASS_NAMES.length, { byClass, problems: r.problems });

  for (const [c, phrase] of Object.entries(PHRASES)) {
    const hits = findHits(phrase, compileClasses(CLASSES));
    check(`fixture: the ${c} phrase is caught by its own class only`, hits.length === 1 && hits[0].class === c, hits);
  }

  const jsonld = `<script type="application/ld+json">{"@type":"FAQPage","mainEntity":[{"name":"Is it live?","acceptedAnswer":{"text":"Yes, real-time scores."}}]}</script>`;
  const j = fixtureLint({ "faq.html": jsonld });
  check("fixture: a JSON-LD block is linted", j.problems.length === 1 && /immediacy claim "real-time" at faq\.html:1/.test(j.problems[0]), j.problems);

  const script = `const BADGE = "Trusted by 40 institutions";`;
  const s = fixtureLint({ "assets/js/badge.js": script });
  check("fixture: a script string is linted", s.problems.length === 2 && s.problems.every((p) => p.includes("customer_count")), s.problems);

  // A number before an object key is code, not a count of customers (#713
  // board data such as `at: 40, clients: 2`); the same words in copy still fail.
  const key = fixtureLint({ "board.js": "{ rank: 2, at: 40, clients: 2 }", "copy.html": "Used by 40 clients and 3 funds." });
  check("fixture: '40, clients:' in an object literal is not a customer count; '40 clients' in copy is",
    key.problems.length === 2 && key.problems.every((p) => p.includes("copy.html") && p.includes("customer_count")), key.problems);

  const row = (extra) => ({ id: "CR-X", class: "immediacy", file: "p.html", match: "real-time", count: 1,
    disposition: "descriptive", reason: "fixture reason text", review_by: "2027-06-15", ...extra });
  const ok = fixtureLint({ "p.html": "real-time" }, [row()]);
  check("fixture: a registered hit passes", ok.problems.length === 0, ok.problems);
  const expired = fixtureLint({ "p.html": "real-time" }, [row({ review_by: "2026-12-01" })]);
  check("fixture: an expired row fails", expired.problems.length === 1 && /review date passed/.test(expired.problems[0]), expired.problems);
  const more = fixtureLint({ "p.html": "real-time\nreal-time" }, [row()]);
  check("fixture: a second, unregistered occurrence fails on the count", more.problems.some((p) => /registered count 1, found 2/.test(p)), more.problems);
  const fewer = fixtureLint({ "p.html": "nothing here" }, [row()]);
  check("fixture: a removed claim fails until its entry is retired", fewer.problems.some((p) => /found 0.*retire/.test(p)), fewer.problems);
  const otherFile = fixtureLint({ "q.html": "real-time" }, [row()]);
  check("fixture: an entry covers its own file only", otherFile.problems.some((p) => p.startsWith("unregistered immediacy")), otherFile.problems);
  const exemptNoIssue = fixtureLint({ "p.html": "real-time" }, [row({ disposition: "pending_decision", added: "2026-12-15", review_by: "2027-01-31" })]);
  check("fixture: an exemption without a decision issue fails", exemptNoIssue.problems.some((p) => /no decision issue/.test(p)), exemptNoIssue.problems);
  const exemptLong = fixtureLint({ "p.html": "real-time" }, [row({ disposition: "pending_decision", decision: "#545", added: "2026-12-15", review_by: "2027-12-31" })]);
  check("fixture: an exemption longer than 120 days fails", exemptLong.problems.some((p) => /longer than 120 days/.test(p)), exemptLong.problems);
  const reword = fixtureLint({ "p.html": "real-time" }, [row({ disposition: "reword_proposed", decision: "#540", added: "2026-12-15", review_by: "2027-01-31" })]);
  check("fixture: a reword entry without proposed text fails", reword.problems.some((p) => /no proposed text/.test(p)), reword.problems);
  const noEvidence = fixtureLint({ "p.html": "real-time" }, [row({ disposition: "evidenced" })]);
  check("fixture: an evidenced entry without an evidence link fails", noEvidence.problems.some((p) => /no evidence link/.test(p)), noEvidence.problems);
  const noReason = fixtureLint({ "p.html": "real-time" }, [row({ reason: "" })]);
  check("fixture: an entry without a reason fails", noReason.problems.some((p) => /reason missing/.test(p)), noReason.problems);
}

/* ---------- the derived file list ---------- */
const FILES = publishedFiles(root);
const EX = configExcludes(root);
check("file list: derived from the tree minus _config.yml excludes", FILES.length > 100 && EX.has("docs") && EX.has("worker"), { n: FILES.length });
check("file list: published pages, layouts, includes, data files and scripts are in",
  ["index.html", "pricing/index.html", "methodology.md", "api.md", "_config.yml", "_data/footer.yml", "assets/js/dashboard.js"]
    .every((f) => FILES.includes(f)) && FILES.some((f) => f.startsWith("_layouts/")) && FILES.some((f) => f.startsWith("_includes/")));
check("file list: changelog notes are out for as long as the site leaves out the changelog they make up",
  fs.existsSync(path.join(root, "_changelog")) && EX.has("CHANGELOG.md") && !FILES.some((f) => f.startsWith("_changelog/")));
check("file list: excluded and non-copy paths are out",
  !FILES.some((f) => /^(docs|worker|test|validation|scripts|node_modules|admin)\//.test(f) || /^assets\/js\/admin/.test(f) || /^assets\/type\//.test(f)),
  FILES.filter((f) => /^(docs|worker|test|admin)\//.test(f)));

/* ---------- the repository ---------- */
{
  const r = lintRegister(REG, FILES, (f) => fs.readFileSync(path.join(root, f), "utf8"), { today: TODAY });
  check(`repository: every claim-class match in ${FILES.length} published files is registered, with exact counts`,
    r.problems.length === 0, r.problems.slice(0, 20));
  const total = REG.entries.reduce((a, e) => a + e.count, 0);
  check("repository: registered counts add up to the matches found", total === r.hits.length, { total, hits: r.hits.length });
  const exempt = REG.entries.filter((e) => e.disposition === "pending_decision" || e.disposition === "reword_proposed");
  check("repository: every exemption names its decision issue and expires", exempt.every((e) => /^#\d+$/.test(e.decision) && e.review_by));
  {
    // "allowed only in a negation": a sentence that denies stating a
    // probability is not a probability claim; the same words asserted are.
    const re = new RegExp(REG.classes.probability.pattern, "gi");
    check("fixture: a negated probability sentence is not a probability claim",
      !"It does not state a probability of default, loss or exploit.".match(re) && !"The score is never a likelihood of loss.".match(re));
    check("fixture: an asserted probability sentence still is",
      ("The band shows the probability of default.".match(re) || []).length === 1 && ("Not audited. The band is the probability of loss.".match(re) || []).length === 1);
    const C = compileClasses(REG.classes);
    check("fixture: a negation wrapped onto the previous line is still a negation",
      findHits("It does not\nstate a probability of default.", C).filter((h) => h.class === "probability").length === 0);
    check("fixture: a claim on the line after unrelated text is still found, on its own line",
      JSON.stringify(findHits("Our team\nshows the probability of default.", C).filter((h) => h.class === "probability").map((h) => h.line)) === "[2]");
  }
  check("repository: no registered claim is in the probability, customer-count or certification classes",
    !REG.entries.some((e) => ["probability", "customer_count", "certification"].includes(e.class)));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
