#!/usr/bin/env node
// Record live upstream responses into the replay-dataset/1 format (#199).
// Developer-run only, for local investigation. Never run by npm test or CI.
//
//   node scripts/record-dataset.mjs --requests reqs.json --id my-case \
//     --licence-class vendor_terms_restricted --licence-id coingecko-free \
//     --out /tmp/replay/my-case [--private-address 0xabc…]
//
// reqs.json is [{ "url": "...", "method": "GET", "body": null }]. A URL may
// carry ${ENV_NAME} placeholders, filled from the environment at fetch time
// so a key is never written into the request file.
//
// At capture:
//   - the request identity is credential-free (worker/lib/request-identity.js);
//   - every secret value the request carried (query secret, path key,
//     ${ENV} value, header value) is replaced in the response by [redacted];
//   - every wallet address in the request, and every --private-address, is
//     replaced everywhere by a salted pseudonym (0x + 40 hex), so a real
//     person's address never reaches the file;
//   - response headers are dropped except content-type.
// Recorded data whose licence class does not permit committing it can only
// be written outside test/datasets/ (the default --out is the OS temp dir).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import {
  requestIdentity, identityKey, isSecretParamName, findCredentialDeep, REDACTED,
} from "../worker/lib/request-identity.js";
import { COMMITTABLE_LICENCE_CLASSES, LICENCE_CLASSES } from "../worker/lib/licence-class.js";

export const RECORDER = "scripts/record-dataset.mjs@1";
const ADDRESS_RE = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sha(text) {
  return "sha256:" + createHash("sha256").update(text).digest("hex");
}

/** Secret values carried by a request: query secrets, Alchemy path keys, header values, extra. */
export function secretsOf(req, extra = []) {
  const out = new Set(extra.filter(Boolean));
  try {
    const u = new URL(req.url);
    for (const [k, v] of u.searchParams) if (isSecretParamName(k) && v) out.add(v);
    if (u.password) out.add(u.password);
    const segs = u.pathname.split("/");
    if (/\.g\.alchemy\.com$/i.test(u.hostname)) {
      for (let i = 0; i < segs.length - 1; i++) if (["v2", "v3"].includes(segs[i]) && segs[i + 1]) out.add(segs[i + 1]);
    }
  } catch { /* unparseable url: identity will throw later */ }
  for (const v of Object.values(req.headers || {})) if (v && String(v).length >= 6) out.add(String(v).replace(/^bearer\s+/i, ""));
  return [...out].filter((s) => s.length >= 6).sort((a, b) => b.length - a.length);
}

/** Salted, deterministic pseudonym for an address (stable within one recording). */
export function pseudonym(addr, salt) {
  return "0x" + createHash("sha256").update(`${salt}:${addr.toLowerCase()}`).digest("hex").slice(0, 40);
}

function scrub(text, secrets, addresses, salt) {
  let t = text;
  for (const s of secrets) t = t.split(s).join(REDACTED);
  return t.replace(ADDRESS_RE, (m) => (addresses.has(m.toLowerCase()) ? pseudonym(m, salt) : m));
}

/**
 * Turn raw captures into redacted entries. Pure; used by the CLI and tests.
 * captures: [{ request: { url, method, body, headers }, response: { status, headers, bodyText }, secrets? }]
 */
export function captureEntries(captures, { privateAddresses = [], salt, observedAt, ingestedAt } = {}) {
  if (!salt) throw new Error("captureEntries: salt required");
  const entries = [];
  for (const c of captures) {
    const secrets = secretsOf(c.request, c.secrets || []);
    const addresses = new Set(privateAddresses.map((a) => a.toLowerCase()));
    const reqText = `${c.request.url} ${typeof c.request.body === "string" ? c.request.body : JSON.stringify(c.request.body ?? "")}`;
    for (const m of reqText.matchAll(ADDRESS_RE)) addresses.add(m[0].toLowerCase());

    const scrubbedReq = {
      url: scrub(c.request.url, secrets, addresses, salt),
      method: c.request.method || "GET",
      body: c.request.body == null ? null : scrub(typeof c.request.body === "string" ? c.request.body : JSON.stringify(c.request.body), secrets, addresses, salt),
    };
    const key = identityKey(requestIdentity(scrubbedReq));
    const bodyText = scrub(c.response.bodyText ?? "", secrets, addresses, salt);
    const ct = (c.response.headers && (c.response.headers["content-type"] || c.response.headers["Content-Type"])) || null;
    let response;
    try {
      if (!ct || !/json/i.test(ct)) throw new Error("not json");
      response = { status: c.response.status, body: JSON.parse(bodyText) };
    } catch {
      response = { status: c.response.status, ...(ct ? { headers: { "content-type": ct } } : {}), body_text: bodyText };
    }
    const e = { key, meta: { observed_at: observedAt ?? null, ingested_at: ingestedAt ?? null, recorded: true }, response };
    const leak = findCredentialDeep(e);
    if (leak) throw new Error(`recorder: credential survived redaction at ${leak.path} (${leak.pattern}); refusing to write`);
    entries.push(e);
  }
  entries.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  return entries;
}

/** Refuse to put non-committable recorded data anywhere under the repository. */
export function assertWritable(outDir, licenceClass) {
  if (!(licenceClass in LICENCE_CLASSES)) throw new Error(`unknown licence class ${licenceClass}`);
  const rel = path.relative(root, path.resolve(outDir));
  const insideRepo = !rel.startsWith("..") && !path.isAbsolute(rel);
  if (insideRepo && !COMMITTABLE_LICENCE_CLASSES.includes(licenceClass)) {
    throw new Error(`licence class ${licenceClass} may not be written inside the repository (${rel}); use an --out outside it`);
  }
}

export function buildRecordedDataset({ id, description, licenceClass, licenceId, entries }) {
  const responses = '{"format":"replay-dataset/1","scenario":' + JSON.stringify(id) + ',"entries":[\n' +
    entries.map((e) => JSON.stringify(e)).join(",\n") + "\n]}\n";
  const files = [{ path: "responses.json", sha256: sha(responses) }];
  const manifest = {
    format: "replay-dataset/1", id, version: 1, state: "draft",
    description: description || `recorded ${id}`,
    provenance: "recorded", licence_class: licenceClass, licence_id: licenceId,
    disclaimer: "Recorded upstream responses, redacted at capture (credentials removed, wallet addresses pseudonymized).",
    recorder: RECORDER, files,
    dataset_hash: sha(files.map((f) => `${f.path}\t${f.sha256}`).sort().join("\n")),
  };
  return { "manifest.json": JSON.stringify(manifest, null, 2) + "\n", "responses.json": responses };
}

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
}
function args(name) {
  return process.argv.flatMap((a, i) => (a === name ? [process.argv[i + 1]] : []));
}

async function main() {
  const id = arg("--id");
  const licenceClass = arg("--licence-class");
  const licenceId = arg("--licence-id");
  const reqFile = arg("--requests");
  if (!id || !licenceClass || !licenceId || !reqFile) {
    console.error("usage: --requests FILE --id NAME --licence-class CLASS --licence-id ID [--out DIR] [--private-address 0x…]");
    process.exit(2);
  }
  const out = arg("--out", path.join(os.tmpdir(), "defiscoring-replay", id));
  assertWritable(out, licenceClass);
  const reqs = JSON.parse(fs.readFileSync(reqFile, "utf8"));
  const salt = randomBytes(16).toString("hex"); // never written: pseudonyms cannot be reversed from the file
  const captures = [];
  const ingestedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  for (const r of reqs) {
    const envVals = [];
    const url = r.url.replace(/\$\{(\w+)\}/g, (_, n) => { const v = process.env[n] || ""; envVals.push(v); return v; });
    const res = await fetch(url, { method: r.method || "GET", body: r.body ?? undefined, headers: r.headers || {} });
    captures.push({
      request: { url, method: r.method || "GET", body: r.body ?? null, headers: r.headers || {} },
      response: { status: res.status, headers: Object.fromEntries(res.headers), bodyText: await res.text() },
      secrets: envVals,
    });
  }
  const entries = captureEntries(captures, { privateAddresses: args("--private-address"), salt, observedAt: ingestedAt, ingestedAt });
  const files = buildRecordedDataset({ id, licenceClass, licenceId, entries });
  fs.mkdirSync(out, { recursive: true });
  for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(out, n), t);
  console.log(`recorded ${entries.length} entries -> ${out}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
