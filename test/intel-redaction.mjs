// INT-015 (#1083): secret detection, redaction and data classification (intel.redaction.v1).
//
// Synthetic only. Every token-shaped canary is assembled at run time from
// parts and random characters, so this file holds no literal that a secret
// scanner (or a reader) would take for a credential.
//
//   node test/intel-redaction.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { classifyRecord, classifyText, releasable, createLogger, isSecretKey, DETECTORS, CLASSES, DISPOSITIONS, LOG_FIELDS, CONTRACT_VERSION } from "../tools/intel/lib/redaction.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
// Failure detail for redaction results: class, disposition and findings
// (detector and path) only, never field values, so a failing run cannot
// print a synthetic secret into the CI log.
function summary(r) {
  return { class: r.class, disposition: r.disposition, findings: (r.findings || []).map((f) => ({ detector: f.detector, path: f.path })) };
}
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 400)));
}

// ---------------------------------------------------------------- canaries
// Deterministic PRNG so a failure reproduces; seed printed on failure.
let seed = 0x1083;
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
const pick = (set, n) => Array.from({ length: n }, () => set[Math.floor(rnd() * set.length)]).join("");
const AN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const UP = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const B64U = AN + "_-";
const j = (...p) => p.join("");

const canary = {
  github_token: () => j("gh", "p_", pick(AN, 36)),
  github_pat: () => j("github", "_pat_", pick(AN + "_", 60)),
  gitlab_token: () => j("gl", "pat-", pick(B64U, 20)),
  aws_access_key_id: () => j("AK", "IA", pick(UP, 16)),
  slack_token: () => j("xo", "xb-", pick("0123456789", 11), "-", pick(AN, 24)),
  stripe_key: () => j("sk", "_live_", pick(AN, 24)),
  google_api_key: () => j("AI", "za", pick(B64U, 35)),
  npm_token: () => j("np", "m_", pick(AN, 36)),
  jwt: () => j("ey", "J", pick(B64U, 20), ".", pick(B64U, 30), ".", pick(B64U, 40)),
  private_key: () => j("-----BEGIN ", "RSA PRIVATE KEY-----\n", pick(AN, 64), "\n-----END ", "RSA PRIVATE KEY-----"),
  high_entropy: () => pick(AN, 20) + "+/" + pick(AN, 20),
};
const pw = () => j("Pw", pick(AN, 14), "!9");

// Every canary issued is remembered; at the end nothing logged or released
// may contain any of them, nor any finding.
const issued = new Set();
const mk = (k) => { const v = canary[k](); issued.add(v); return v; };
const mkpw = () => { const v = pw(); issued.add(v); return v; };
const leaks = (s) => [...issued].filter((c) => s.includes(c) || s.includes(c.slice(4, 24)));

// ---------------------------------------------------------------- contract
check("contract version is stable", CONTRACT_VERSION === "intel-redaction/2", CONTRACT_VERSION);
check("classes are the architecture's, ordered ci-public < ci-internal < restricted < customer-data", CLASSES.join(",") === "ci-public,ci-internal,restricted,customer-data", CLASSES);
check("every detector id is unique and lowercase", new Set(DETECTORS.map((d) => d.id)).size === DETECTORS.length && DETECTORS.every((d) => /^[a-z0-9_]+$/.test(d.id)));

const clean = { record_type: "synthetic_case", record_id: "case-1", name: "renders the score card", outcome: "passed", duration_ms: 41,
  commit: "0123456789abcdef0123456789abcdef01234567", digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  run: "3f2504e0-4f89-41d3-9a0c-0305e82c3301", author: "ci-bot@example.com", host: "10.0.0.12", loopback: "127.0.0.1", docs_ip: "192.0.2.10",
  path: "test/fixtures/intel/validate/ok.jsonl", tags: ["unit", "smoke"], count: 12, token_count: 3, flag: true };
{
  const r = classifyRecord(clean);
  check("clean CI record: accept, internal, no findings", r.disposition === "accept" && r.class === "ci-internal" && r.findings.length === 0, r);
  check("clean CI record: value unchanged", JSON.stringify(r.value) === JSON.stringify(clean), r.value);
  check("base class is respected when nothing is found", classifyRecord({ a: "b" }, { base: "ci-public" }).class === "ci-public");
  let threw = false; try { classifyRecord({}, { base: "secret" }); } catch { threw = true; }
  check("an unknown base class is refused", threw);
  threw = false; try { classifyText(42); } catch { threw = true; }
  check("classifyText refuses a non-string", threw);
}

// ---------------------------------------------------------------- detectors
const definite = ["github_token", "github_pat", "gitlab_token", "aws_access_key_id", "slack_token", "stripe_key", "google_api_key", "npm_token", "jwt", "private_key"];
for (const k of definite) {
  const id = k === "github_pat" ? "github_token" : k;
  const c = mk(k);
  const r = classifyText(`step failed: using ${c} for upload`);
  check(`${k}: detected as ${id}, secret, redacted`, r.findings.some((f) => f.detector === id) && r.class === "restricted" && !r.value.includes(c) && r.value.includes(`[REDACTED:${id}]`), r);
  check(`${k}: surrounding text kept`, r.value.startsWith("step failed: using ") && r.value.endsWith(" for upload"), r.value);
}
{
  const p = mkpw();
  let r = classifyText(`clone https://deploy:${p}@git.internal.test/repo.git`);
  check("url_credentials: user:password@ redacted, scheme kept", r.findings.some((f) => f.detector === "url_credentials") && !r.value.includes(p) && r.value.includes("https://[REDACTED:url_credentials]"), r.value);
  const t = mkpw() + pick(AN, 8);
  r = classifyText(`curl -H "Authorization: Bearer ${t}"`);
  check("authorization_header: bearer value redacted, header name kept", r.findings.some((f) => f.detector === "authorization_header") && !r.value.includes(t) && /Authorization: Bearer \[REDACTED/.test(r.value), r.value);
  for (const form of ["DB_PASSWORD=%", "client_secret: %", "api-key = '%'", "SERVICE_TOKEN=\"%\"", "access_key:%", "{\"client_secret\":\"%\"}", "{ 'db_password' : '%' }", "{\\\"api_key\\\":\\\"%\\\"}"]) {
    const v = mkpw();
    r = classifyText("env " + form.split("%").join(v) + " end");
    check(`secret_assignment: ${form.split("%").join("…")}`, r.findings.some((f) => f.detector === "secret_assignment") && !r.value.includes(v), r.value);
  }
  r = classifyText('{"token": null, "has_password": true, "tokens": 12, "secret": ""}');
  check("secret_assignment: JSON keys without a value of their own are not credentials", r.findings.length === 0, r);
  r = classifyText("password=[REDACTED:secret_field]");
  check("secret_assignment: an existing marker is not redacted again, and keeps the text restricted", r.value === "password=[REDACTED:secret_field]" && r.class === "restricted" && r.findings.length === 1 && r.findings[0].action === "none", r);
  r = classifyText("deployer [REDACTED:wallet_address] asked [REDACTED:something_else]");
  check("prior marker: one that is not a credential's changes nothing", r.findings.length === 0 && r.disposition === "accept", r);
  const tail = mkpw();
  r = classifyText(`password=[REDACTED:x]${tail}`);
  check("secret_assignment: a fake marker prefix does not shield the rest", !r.value.includes(tail), r.value);
}
{
  let r = classifyText("contact alice.smith@corp-mail.io about the flake");
  check("email: real domain is customer-data → refuse, redacted in the copy", r.class === "customer-data" && r.disposition === "refuse" && r.value === "contact [REDACTED:email] about the flake", r);
  for (const ok of ["ci@example.com", "a@sub.example.org", "x@thing.invalid", "y@host.test", "bot@localhost.localhost"]) {
    r = classifyText(`by ${ok}`);
    check(`email: reserved domain allowed (${ok})`, r.findings.length === 0, r);
  }
  r = classifyText("client 8.8.4.4 hit 10.1.2.3 via 172.20.0.5, 192.168.1.1, 169.254.0.1, 100.64.0.1, 198.51.100.7, 203.0.113.9, 127.0.0.1");
  check("ipv4_public: only the public address is redacted", r.findings.length === 1 && r.findings[0].detector === "ipv4_public" && r.value.includes("10.1.2.3") && !r.value.includes("8.8.4.4"), r);
  check("ipv4: version strings like 1.2.3 are not addresses", classifyText("node 20.11.1 and v1.2.3").findings.length === 0);
  r = classifyText("deployer 0x" + "aB".repeat(20) + " signed");
  check("wallet_address: 0x + 40 hex redacted, stays ci-internal (accept_redacted)", r.findings[0]?.detector === "wallet_address" && r.class === "ci-internal" && r.disposition === "accept_redacted", r);
  check("wallet_address: a 64-hex tx hash is not a wallet", classifyText("tx 0x" + "ab".repeat(32)).findings.length === 0);
}

// ---------------------------------------------------------------- joined to a name
{
  const kinds = [..."pousr"].map((x) => ["github_token", j("gh", x, "_"), pick(AN, 36)]).concat([..."abeoprs"].map((x) => ["slack_token", j("xo", "x", x, "-"), pick(AN, 12)]),
    ["pat", "dt", "rt", "cbt", "ptt", "ft", "soat", "oas", "agent", "imt"].map((x) => ["gitlab_token", j("gl", x, "-"), pick(AN, 20)]),
    ["sk", "rk", "pk"].flatMap((x) => ["live", "test"].map((y) => ["stripe_key", j(x, "_", y, "_"), pick(AN, 16)])), ["AK", "AS"].map((x) => ["aws_access_key_id", j(x, "IA"), pick(UP, 16)]));
  const missed = kinds.filter(([id, prefix, rest]) => !classifyText(`KEY_${prefix}${rest}`).findings.some((f) => f.detector === id)).map(([, prefix]) => prefix);
  check(`every prefix of a token format is known (${kinds.length})`, missed.length === 0, missed);
  // "_" is a word character: a token next to one is still a token.
  for (const k of definite.filter((x) => x !== "private_key")) {
    const id = k === "github_pat" ? "github_token" : k;
    for (const [where, wrap] of [["after a name", (c) => `KEY_${c}`], ["before a suffix", (c) => `${c}_old`], ["in a file name", (c) => `test/fix_${c}.mjs`], ["after an escaped line break", (c) => `failed\\n${c} end`]]) {
      const c = mk(k), r = classifyText(wrap(c));
      check(`${k} ${where}: found`, r.findings.some((f) => f.detector === id) && !r.value.includes(c), summary(r));
    }
  }
  let r = classifyText("peer ip_8.8.4.4_eu");
  check("ipv4_public joined to a name: refused", r.disposition === "refuse" && !r.value.includes("8.8.4.4"), r);
  r = classifyText("deployer_0x" + "aB".repeat(20) + "_main");
  check("wallet_address joined to a name: redacted", r.disposition === "accept_redacted" && !/aBaB/.test(r.value), r);
  for (const who of ["jos\u00e9", "jose\u0301", "\u0438\u0432\u0430\u043d", "bob.k"]) for (const [at, tail] of [["@corp-mail.io", ""], ["@corp-mail.io", "_1"], ["%40corp-mail.io", ""], ["@m\u00fcnchen-post.de", ""]]) {
    r = classifyText(`by ${who}${at}${tail} today`);
    check(`email: ${JSON.stringify(who + at + tail)} refused, no part of the address left`, r.disposition === "refuse" && r.value === `by [REDACTED:email]${tail} today`, r);
  }
  check("email: reserved domains stay allowed with a letter outside ASCII and percent-encoded", ["jos\u00e9@example.com", "ci%40example.com", "ci@example.com_1"].every((s) => classifyText(s).findings.length === 0));
  check("email: package versions and scopes are not addresses", ["wrangler@4.95.0", "pkg@1.0.0-rc.1", "actions/checkout@v4.2.2", "npm/%40scope%2fpkg.js", "image" + "@sha256.abc1"].every((s) => classifyText(s).findings.length === 0));
}

// ---------------------------------------------------------------- quoted values
{
  const words = () => { const v = `${pick(AN, 3)} ${pick(AN, 4)} ${pick(AN, 3)} ${pick(AN, 5)}`; issued.add(v); return v; };
  for (const form of ['password="%"', "password='%'", '{"password":"%"}', "{ 'db_password' : '%' }", '{\\"api_key\\":\\"%\\"}', "password => '%'", 'clientSecret := "%"', 'password="%', 'password="%\nnext line']) {
    const v = words(), r = classifyText("env " + form.split("%").join(v));
    check(`secret_assignment, value with spaces: ${JSON.stringify(form.split("%").join("…"))}`, r.disposition === "quarantine" && v.split(" ").every((w) => !r.value.includes(w)), r.value);
  }
  let r = classifyText('password="[REDACTED:email] ' + "rest of it" + '" end');
  check("secret_assignment: a marker does not shield the rest of a quoted value", !r.value.includes("rest of it") && r.value.endsWith('" end'), r.value);
  r = classifyText('password="it\\"s all of it" end');
  check("secret_assignment: an escaped quote does not end the value", r.value === 'password="[REDACTED:secret_assignment]" end', r.value);
  r = classifyText('password="' + "pass phrase one" + '", user="ci"');
  check("secret_assignment: the value ends at its closing quote", r.value === 'password="[REDACTED:secret_assignment]", user="ci"', r.value);
  r = classifyText('Authorization: Basic ' + pick(AN, 16)); const q = classifyText('{"Authorization": "Basic ' + pick(AN, 16) + '"}');
  check("authorization_header: quoted JSON form too", r.disposition === "quarantine" && q.disposition === "quarantine", [summary(r), summary(q)]);
  check("url_credentials: a password without a user name", classifyText("redis://:" + mkpw() + "@cache.invalid").disposition === "quarantine");
}

// ---------------------------------------------------------------- nothing lost
{
  // The patterns of the first version, as [pattern, keeps its first group,
  // detector whose allow rule applies]. What one covers must stay covered.
  const before = [
    [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g], [/\b(?:gh[pousr]_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9_]{20,255})\b/g],
    [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g], [/\bxox[abeoprs]-[A-Za-z0-9-]{10,}\b/g], [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g], [/\bAIza[0-9A-Za-z_-]{35}\b/g], [/\bnpm_[A-Za-z0-9]{36}\b/g],
    [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g], [/\b([a-z][a-z0-9+.-]{1,15}:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi, true],
    [/\b(authorization\s*[:=]\s*(?:bearer|basic|token)?\s*|bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, true],
    [/\b([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credential)[A-Za-z0-9_.-]*\\?["']?\s*[:=]\s*\\?["']?)(?!\[REDACTED:[a-z_]+\](?:[\s"',;]|$))[^\s"',;]{6,}/gi, true],
    [/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/g, false, "email"], [/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, false, "ipv4_public"], [/\b0x[0-9a-fA-F]{40}\b/g],
  ].map(([re, keep, id]) => ({ re, keep, allow: DETECTORS.find((d) => d.id === id)?.allow }));
  const covered = (list, s) => {
    const c = new Uint8Array(s.length);
    for (const d of list) for (const m of s.matchAll(d.re)) if (!d.allow?.(m[0])) c.fill(1, m.index + (d.keep ? m[1].length : 0), m.index + m[0].length);
    return c;
  };
  const parts = ["token", "secret", "password", "pwd", "api_key", "access-key", "credential", "authorization", "bearer", "Basic", "=", ":", "=>", ":=", " ", "\t", '"', "'", "\\", ",", ";", "\n", "_", "-", ".", "/", "@", "%40", "\u00e9", "x", "1", "abcdef", "a b c", "corp-mail.io", "com", "example.com", "8.8.4.4", "10.0.0.1", "https://", "u:p@", "ey" + "J", "abcdefgh", "0x" + "aB".repeat(20), "f".repeat(40), "[REDACTED:secret_field]", "-----BEGIN PRIV" + "ATE KEY-----", "-----END PRIV" + "ATE KEY-----"];
  let lost = 0, hits = 0, first;
  for (let i = 0; i < 40000; i++) {
    const s = Array.from({ length: 1 + Math.floor(rnd() * 12) }, () => (rnd() < 0.12 ? canary[definite[Math.floor(rnd() * 8)]]() : parts[Math.floor(rnd() * parts.length)])).join("");
    const was = covered(before, s), is = covered(DETECTORS, s);
    if (was.includes(1)) hits++;
    if (was.some((v, k) => v && !is[k])) { lost++; first ??= i; }
  }
  check(`nothing lost: every character the first patterns covered is still covered (40000 texts, ${hits} with a match)`, lost === 0 && hits > 10000, { lost, first });
}

// ---------------------------------------------------------------- linear time
{
  // Repeating a piece of a pattern is its worst case. At this size a linear
  // scan takes well under 0.2 s and a quadratic one many seconds, so the bound
  // is far from both. The first slow text ends the test.
  const pieces = ["token-", "secret.", "password", "token ", 'token="', "token='", "api_key_", "a.", "1.", "a-", "a", "\u00e9", "a@a.", "a%40a.", "%40", "ey" + "J-", "ey" + "Jaaaaaaaa-", "ey" + "Jaaaaaaaa.", "-----BEGIN ", "a://b:", "authorization ", "bearer ", "gh" + "p_", "AI" + "za", "xo" + "xb-", " "];
  const slow = [], SIZE = 150000;
  for (const p of pieces) for (const [pre, post] of [["", ""], ["authorization:", "!"], ["token", "!"], ["x@", "!"]]) {
    if (slow.length) break;
    const s = pre + p.repeat(Math.ceil(SIZE / p.length)) + post;
    const t0 = performance.now(); classifyText(s); const ms = performance.now() - t0;
    if (ms > 1500) slow.push({ pre, p, ms: Math.round(ms) });
  }
  check(`linear time: ${pieces.length * 4} repeated pieces of ${SIZE} characters`, slow.length === 0, slow);
}

// ---------------------------------------------------------------- false positives
{
  const fp = [
    "commit 0123456789abcdef0123456789abcdef01234567 passed",
    "sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "run 3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    "test/fixtures/intel/validate/unknown-field-secret-looking-key.jsonl",
    "quarantine/e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855.jsonl",
    "intake/v1/e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855.json",
    "AssertionError: expected 200 to equal 404 in scoreCardRendersWhenWalletMissing",
    "skipped: token_count exceeded",
    "the session ended",
    "ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFGHIJ",
    "12345678901234567890123456789012345",
  ];
  for (const s of fp) {
    const r = classifyText(s);
    check(`no false positive: ${s.slice(0, 48)}`, r.findings.length === 0 && r.value === s, r);
  }
}

// ---------------------------------------------------------------- uncertain
{
  const c = mk("high_entropy");
  const r = classifyRecord({ name: "x", blob: `payload ${c}` });
  const slashy = j(pick(AN, 14), "/", pick(AN, 14), "/", pick(AN, 14));
  issued.add(slashy);
  check("high entropy: a mixed-case token split by slashes is not a path", classifyText(slashy).disposition === "quarantine", classifyText(slashy));
  check("high entropy: quarantined, never released", r.disposition === "quarantine" && r.findings[0].detector === "high_entropy" && releasable([r]).length === 0, r);
  check("high entropy: redacted in the held copy too", !JSON.stringify(r.value).includes(c), r.value);
}

// ---------------------------------------------------------------- record walk
{
  const s1 = mkpw(), s2 = mkpw(), gh = mk("github_token");
  const rec = { name: "ok", token_count: 7, api_key: s1, config: { clientSecret: s2, pin_password: 123456, retries: 3 }, steps: [{ log: `push with ${gh}` }], password: "", token: "[REDACTED:secret_field]" };
  const r = classifyRecord(rec);
  const v = JSON.stringify(r.value);
  check("secret-named field: string value redacted", r.value.api_key === "[REDACTED:secret_field]", summary(r));
  check("secret-named field: camelCase name recognised", r.value.config.clientSecret === "[REDACTED:secret_field]", summary(r));
  check("secret-named field: numeric value redacted too", r.value.config.pin_password === "[REDACTED:secret_field]", summary(r));
  check("secret-named field: empty string and exact marker left alone", r.value.password === "" && r.value.token === "[REDACTED:secret_field]", summary(r));
  check("non-secret sibling and secret-named counter kept", r.value.config.retries === 3 && r.value.name === "ok" && r.value.token_count === 7, summary(r));
  check("nested array value scanned", r.value.steps[0].log === "push with [REDACTED:github_token]", summary(r));
  check("record: restricted, quarantined (never released, even redacted)", r.class === "restricted" && r.disposition === "quarantine" && releasable([r]).length === 0, summary(r));
  const again = classifyRecord(r.value);
  check("record: the redacted copy is still restricted, is never released and is stable", again.disposition === "quarantine" && releasable([again]).length === 0 && JSON.stringify(again.value) === JSON.stringify(r.value) && again.findings.every((f) => f.action === "none"), summary(again));
  check("record: no canary in redacted value", leaks(v).length === 0, leaks(v));
  check("record: paths name fields only", r.findings.filter((f) => f.action !== "none").map((f) => f.path).sort().join(",") === "api_key,config.clientSecret,config.pin_password,steps[0].log", r.findings);
  check("record: input not mutated", rec.api_key === s1 && rec.steps[0].log.includes(gh));
}
{
  const gh = mk("github_token");
  const r = classifyRecord({ meta: { [gh]: 1, inner: { [gh + "x"]: { deep: "mail owner@corp-mail.io" } } } });
  check("secret-looking key: held (customer data beneath makes it refuse)", r.disposition === "refuse" && r.findings.some((f) => f.detector === "key_github_token" && f.action === "quarantine"), r);
  const k2 = classifyRecord({ meta: { [mk("github_token")]: 1 } });
  check("secret-looking key alone: quarantined", k2.disposition === "quarantine" && k2.class === "restricted", k2);
  check("secret-looking key: never in a path (also of a finding below it) or the value", r.findings.some((f) => f.detector === "email") && leaks(JSON.stringify(r.findings) + JSON.stringify(r.value)).length === 0, r);
  const e = classifyRecord({ "someone@corp-mail.io": "x" });
  check("customer-data key: refused, finding at the root", e.disposition === "refuse" && e.findings[0].path === "(root)" && !JSON.stringify(e).includes("corp-mail"), e);
}
{
  let deep = "leaf"; for (let i = 0; i < 40; i++) deep = { d: deep };
  const r = classifyRecord(deep);
  check("over-deep record: quarantined, no throw", r.disposition === "quarantine" && r.findings.some((f) => f.detector === "too_deep"), r.findings);
  check("non-string scalars pass through", JSON.stringify(classifyRecord({ a: 1, b: false, c: null, d: [1.5] }).value) === '{"a":1,"b":false,"c":null,"d":[1.5]}');
  const proto = JSON.parse('{"__proto__":{"polluted":1},"x":"y"}');
  const pr = classifyRecord(proto);
  check("__proto__ key: copied as data, no prototype pollution", ({}).polluted === undefined && Object.getPrototypeOf(pr.value) === null, pr.value);
}

// ---------------------------------------------------------------- allow rules
{
  const a = classifyRecord({ owner: "maintainer@corp-mail.io" }, { allow: [{ detector: "email", path: "owner" }] });
  check("allow: email waived at its reviewed path", a.disposition === "accept" && a.value.owner === "maintainer@corp-mail.io", a);
  const b = classifyRecord({ other: "maintainer@corp-mail.io" }, { allow: [{ detector: "email", path: "owner" }] });
  check("allow: waiver does not spread to other paths", b.disposition === "refuse", b);
  const c = mk("high_entropy");
  const d = classifyRecord({ fixtures: [{ seed: c }] }, { allow: [{ detector: "high_entropy", path: /^fixtures\[\d+\]\.seed$/ }] });
  check("allow: uncertain finding waived by a regex path", d.disposition === "accept" && d.findings.length === 0, d);
  issued.delete(c); // waived on purpose: it is allowed to be released
  const gh = mk("github_token");
  const e = classifyRecord({ log: gh }, { allow: [{ detector: "github_token", path: "log" }, { detector: "github_token", path: /.*/ }] });
  check("allow: a secret detector can never be waived", e.value.log === "[REDACTED:github_token]" && e.class === "restricted", summary(e));
  const s = mkpw();
  const f = classifyRecord({ api_key: s }, { allow: [{ detector: "secret_field", path: "api_key" }] });
  check("allow: a secret-named field can never be waived", f.value.api_key === "[REDACTED:secret_field]", summary(f));
}

// ---------------------------------------------------------------- releasable
{
  const rs = [classifyRecord(clean), classifyRecord({ log: "deployer 0x" + "Ab".repeat(20) }), classifyRecord({ log: "x " + mk("aws_access_key_id") }), classifyRecord({ blob: mk("high_entropy") }), classifyRecord({ [mk("npm_token")]: 1 }), classifyRecord({ who: "person@corp-mail.io" })];
  const out = releasable(rs);
  check("releasable: accept and accept_redacted only", out.length === 2 && rs.map((r) => r.disposition).join(",") === "accept,accept_redacted,quarantine,quarantine,quarantine,refuse", rs.map((r) => r.disposition));
  check("releasable: redacted values only, no canary, no customer data", leaks(JSON.stringify(out)).length === 0 && !JSON.stringify(out).includes("corp-mail") && !JSON.stringify(out).includes("Ab".repeat(20)), out);
  check("every disposition is a documented one", rs.every((r) => DISPOSITIONS.includes(r.disposition)));
}

// ---------------------------------------------------------------- logger
const sinkLines = [];
const log = createLogger((l) => sinkLines.push(l));
{
  log("batch.accepted", { request_id: "req-01HZY", identity: "ci/github-actions", records: 12, bytes: 4096, class: "internal", disposition: "accept", object_key: "quarantine/e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855.jsonl" });
  const e = JSON.parse(sinkLines.at(-1));
  check("logger: allowlisted identifier fields kept", e.event === "batch.accepted" && e.records === 12 && e.identity === "ci/github-actions" && e.object_key.startsWith("quarantine/") && !("dropped_fields" in e), e);
  log("batch.rejected", { code: "parse", line: 3, path: "meta.<key>", raw_body: "anything", message: "free text with spaces", err: new Error("x"), detail: { a: 1 } });
  const r = JSON.parse(sinkLines.at(-1));
  check("logger: unknown fields, free text and objects dropped and counted", r.code === "parse" && r.path === "meta.<key>" && r.dropped_fields === 4 && !("raw_body" in r), r);
  log("auth.failed", { identity: mk("github_token"), request_id: mk("aws_access_key_id"), batch_id: mk("high_entropy"), object_key: mk("gitlab_token"), status: 401 });
  const a = JSON.parse(sinkLines.at(-1));
  check("logger: identifier-shaped canaries are dropped, not printed", a.status === 401 && a.dropped_fields === 4 && !("identity" in a), a);
  log("Bad Event " + mk("npm_token"), {});
  check("logger: an invalid event name is replaced", JSON.parse(sinkLines.at(-1)).event === "invalid_event");
  log("x", { records: NaN, bytes: Infinity, line: 1 });
  check("logger: non-finite numbers dropped", JSON.parse(sinkLines.at(-1)).dropped_fields === 2);
  check("logger: field allowlist has no free-text field", !LOG_FIELDS.some((f) => /message|body|detail|value|text|error/.test(f)), LOG_FIELDS);
  let threw = false; try { createLogger(null); } catch { threw = true; }
  check("logger: needs a sink", threw);
}

// ---------------------------------------------------------------- key names
check("isSecretKey: matches", ["api_key", "apiKey", "GITHUB_TOKEN", "db.password", "clientSecret", "session", "x-authorization", "private_key", "aws_access_key"].every(isSecretKey));
check("isSecretKey: does not match", !["name", "tokenizer_version", "description", "sessions_total", "keyboard", "passed", "outcome"].some(isSecretKey), ["name", "tokenizer_version", "description", "sessions_total", "keyboard", "passed", "outcome"].filter(isSecretKey));

// ---------------------------------------------------------------- fuzz
{
  // Wrap canaries in random noise and structure; every one must disappear
  // from the value, the findings and the log line, and classification must
  // never throw.
  const kinds = Object.keys(canary);
  let bad = 0, thrown = 0, firstBad;
  for (let i = 0; i < 2000; i++) {
    const k = kinds[Math.floor(rnd() * kinds.length)];
    const c = mk(k);
    const noise = () => pick(" .,:;()'\"=\n\tabcXYZ019", Math.floor(rnd() * 6));
    // Canaries joined to a name have their own tests above.
    const sep = () => pick(" :=\"'(\n", 1);
    const s = noise() + sep() + c + sep() + noise();
    const shape = Math.floor(rnd() * 4);
    const rec = shape === 0 ? { log: s } : shape === 1 ? { steps: [{ out: [s] }] } : shape === 2 ? { a: { b: { c: s } }, n: i } : { msg: "x" + s };
    try {
      const r = classifyRecord(rec);
      log("fuzz", { request_id: c, records: i, class: r.class, disposition: r.disposition, detector: r.findings[0]?.detector ?? "none" });
      const blob = JSON.stringify(r.value) + JSON.stringify(r.findings) + sinkLines.at(-1);
      if (blob.includes(c) || r.findings.length === 0) { bad++; firstBad ??= { k, s: JSON.stringify(s).length, r: r.findings }; }
    } catch (e) { thrown++; firstBad ??= String(e); }
  }
  check("fuzz: 2000 wrapped canaries, all detected and removed", bad === 0, firstBad);
  check("fuzz: classification never throws", thrown === 0, firstBad);
}

// ---------------------------------------------------------------- global no-leak
{
  const all = sinkLines.join("\n");
  const found = leaks(all);
  check(`no canary reached any log line (${sinkLines.length} lines, ${issued.size} canaries)`, found.length === 0, found.length);
}

// ---------------------------------------------------------------- contract drift
{
  const c = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/redaction.v1.json"), "utf8"));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check("contract: version, classes and dispositions match the module", c.contract_version === CONTRACT_VERSION && same(c.classes, CLASSES) && same(c.dispositions, DISPOSITIONS), c);
  const ids = DETECTORS.map((d) => ({ id: d.id, class: d.class }));
  check("contract: every definite detector and its class is listed", same(c.detectors.slice(0, ids.length), ids), { contract: c.detectors, module: ids });
  check("contract: log field allowlist matches", same(c.log_fields, LOG_FIELDS), c.log_fields);
  check("contract: classes are the architecture's data classes", ["ci-public", "ci-internal", "restricted", "customer-data"].every((k) => fs.readFileSync(path.join(root, "docs/intel/redaction.md"), "utf8").includes("`" + k + "`")));
}

// ---------------------------------------------------------------- isolation
{
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/redaction.js"), "utf8");
  check("redaction.js imports nothing", !/^\s*import\s/m.test(src) && !/\brequire\(/.test(src) && !/\bimport\(/.test(src));
  check("redaction.js holds no token-shaped literal", classifyText(src.replace(/\/[^\n]*\/[gimsuy]*,/g, "")).findings.filter((f) => f.class === "restricted" && f.action !== "none" && f.detector !== "secret_assignment").length === 0);
  const prod = fs.readdirSync(path.join(root, "worker"), { recursive: true }).filter((f) => /\.m?js$/.test(f));
  check("production worker/ never imports the intelligence modules", prod.every((f) => !fs.readFileSync(path.join(root, "worker", f), "utf8").includes("intelligence-ingest")));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
