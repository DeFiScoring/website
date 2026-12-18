#!/usr/bin/env node
// Developer-run recorder (#199). It captures live responses into the
// dataset format for local investigation.
//
//   node scripts/record-dataset.mjs --id my-capture --url 'https://…' [--url …]
//        [--secret-env ETHERSCAN_API_KEY] [--keep-address 0x…] [--out DIR]
//        [--licence-class restricted|redistributable|owner-cleared]
//
// What it does at capture time:
//   - Credentials are removed. The request identity is safeLocator(), and
//     the value of every --secret-env variable is replaced with "<redacted>"
//     wherever it appears in a response.
//   - Every 0x-prefixed 40-hex address is replaced with a pseudonym, except
//     those passed with --keep-address (contracts). The pseudonym uses a
//     random salt that is never written down, so a pseudonym cannot be
//     linked back to the real address.
//   - Recorded vendor data may be committed only when the source register
//     (#195) allows it. The default licence class is "restricted", and a
//     restricted capture is refused under test/datasets/. Write it to a
//     directory outside the repository instead.
//   - The manifest names its provenance (#199): `source` (the hosts read,
//     never a credential), `captured_at` (UTC) and `permitted_use` (what the
//     licence class allows). verifyDataset() rejects a recorded dataset
//     missing any of the three.
//
// Outside the CLI, makeRecorder() and scrubCapture() are exported for the
// offline test, which feeds a sample containing a fake key and a fake
// address and checks that neither survives.
import { randomBytes, createHmac } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256, requestIdentity, DATASET_FORMAT_VERSION, DATASETS_DIR, COMMITTABLE_RECORDED, LICENCE_CLASSES, PERMITTED_USE } from "../test/lib/replay.mjs";
import { containsCredential } from "../worker/lib/evidence.js";

const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const SECRET_PARAM = /([?&;][\w-]*?(?:api[-_]?key|apikey|key|access[-_]?token|token|secret|password|passwd|auth|signature|sig)=)[^&\s"'\\]*/gi;
// Credentials that carry no parameter name (#194 containsCredential shapes).
// A response can echo them without the developer having listed them.
const SECRET_SHAPES = [
  // Alchemy-style path key (also covers /nft/v3/<key>). An address segment is
  // not a key: it is left for the ADDRESS pseudonymisation below, so two
  // wallets keep two distinct locators.
  [/(\/v[23]\/)(?!0x[0-9a-fA-F]{40}(?![0-9a-fA-F]))[A-Za-z0-9_-]{16,}(?=\/|$|["'\s?])/g, "$1<redacted>"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "<redacted>"],
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, "<redacted>"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/g, "<redacted>"],
  [/(\bbearer\s+)[A-Za-z0-9._-]+/gi, "$1<redacted>"],
  [/("[\w-]*?(?:api[-_]?key|apikey|access[-_]?token|client[-_]?secret|secret[-_]?key|private[-_]?key|password|passwd)"\s*:\s*")(?!0x[0-9a-fA-F]*")[^"]{6,}"/gi, '$1<redacted>"'],
];

/** Replace secrets and personal addresses in a string. */
export function scrubText(text, { secrets = [], keep = [], salt, seen }) {
  let out = String(text);
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("<redacted>");
  // A response can echo a request URL. Redact credential-shaped parameters there too.
  out = out.replace(SECRET_PARAM, "$1<redacted>");
  for (const [re, to] of SECRET_SHAPES) out = out.replace(re, to);
  const keepSet = new Set(keep.map((a) => a.toLowerCase()));
  out = out.replace(ADDRESS, (a) => {
    if (keepSet.has(a.toLowerCase())) return a;
    seen?.add(a.toLowerCase());
    return "0x" + createHmac("sha256", salt).update(a.toLowerCase()).digest("hex").slice(0, 40);
  });
  return out;
}

/**
 * Wrap a fetch so each call is captured as a dataset entry. Returns
 * { fetch, entries() }. The identity and the body are scrubbed as they are
 * captured. Nothing unscrubbed is retained.
 */
export function makeRecorder(realFetch, { secrets = [], keep = [], salt = randomBytes(32) } = {}) {
  const captured = new Map();
  // Original addresses, held in memory only so that the final check can
  // prove none of them was written.
  const seen = new Set();
  const opts = { secrets, keep, salt, seen };
  return {
    async fetch(input, init = {}) {
      const url = typeof input === "string" ? input : input.url;
      const method = init.method || "GET";
      const res = await realFetch(input, init);
      const text = await res.clone().text();
      const id = scrubText(requestIdentity(method, url, init.body), opts);
      let body;
      try { body = { json: JSON.parse(scrubText(text, opts)) }; } catch { body = { text: scrubText(text, opts) }; }
      const headers = {};
      for (const h of ["content-type", "retry-after"]) if (res.headers.get(h)) headers[h] = res.headers.get(h);
      const response = { status: res.status, ...(Object.keys(headers).length ? { headers } : {}), ...body };
      if (!captured.has(id)) captured.set(id, { request: id, responses: [] });
      captured.get(id).responses.push(response);
      return res;
    },
    entries: () => [...captured.values()],
    originals: () => [...seen],
  };
}

/**
 * Final check before anything is written. Throws if a secret or a
 * credential-shaped parameter survived. Returns any original address
 * that is still present (an empty list when the capture is clean).
 */
export function scrubCapture(entries, { secrets = [], originals = [] } = {}) {
  const text = JSON.stringify(entries);
  for (const s of secrets) if (s && text.includes(s)) throw new Error("recorder: a secret value survived scrubbing");
  // A parameter whose value is already "<redacted>" is fine; anything else credential-shaped is not.
  if (containsCredential(text.replace(/[?&;][\w-]*=<redacted>/g, ""))) throw new Error("recorder: a credential-shaped parameter survived scrubbing");
  const lower = text.toLowerCase();
  return originals.filter((a) => lower.includes(a.toLowerCase()));
}

/**
 * The hosts a capture read from, taken from each entry's request identity
 * (method, then the credential-free locator). Sorted and de-duplicated.
 */
export function captureSources(entries) {
  const hosts = new Set();
  for (const e of entries) {
    // safeLocator() drops the scheme: "GET host[:port]/path?query".
    const m = /^[A-Z]+ ([a-z0-9.-]+)(?::\d+)?(?:[/?]|$)/i.exec(String(e.request || ""));
    if (m) hosts.add(m[1].toLowerCase());
  }
  return [...hosts].sort();
}

export function recordedManifest(id, entries, { licenceClass = "restricted", description = "Developer capture.", capturedAt = new Date().toISOString(), source } = {}) {
  if (!LICENCE_CLASSES.includes(licenceClass) || licenceClass === "synthetic") throw new Error(`recorder: licence class must be one of restricted, ${COMMITTABLE_RECORDED.join(", ")}`);
  const responses = canonicalJson({ entries });
  const manifest = {
    format: DATASET_FORMAT_VERSION, id, version: 1, status: "draft", description,
    provenance: "recorded", licence_class: licenceClass,
    // #199: where it came from, when, and what the licence class permits.
    source: source || captureSources(entries), captured_at: capturedAt, permitted_use: PERMITTED_USE[licenceClass],
    disclaimer: "Recorded capture with credentials removed and addresses pseudonymised. It is not evidence about any customer.",
    files: { "responses.json": sha256(Buffer.from(responses)) },
  };
  return { manifest, files: { "manifest.json": canonicalJson(manifest), "responses.json": responses } };
}

/** Where a capture may be written. Refuses test/datasets/ for a class that does not permit committing. */
export function outputDir(id, out, licenceClass) {
  const dir = path.resolve(out || path.join(process.env.TMPDIR || "/tmp", "defi-recordings"), id);
  const inRepoDatasets = dir.startsWith(DATASETS_DIR + path.sep);
  if (inRepoDatasets && !COMMITTABLE_RECORDED.includes(licenceClass)) {
    throw new Error(`recorder: licence class "${licenceClass}" may not be written under test/datasets/ (#195)`);
  }
  return dir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const all = (flag) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
  const one = (flag, d) => all(flag)[0] ?? d;
  const id = one("--id");
  const urls = all("--url");
  if (!id || !urls.length) { console.error("usage: record-dataset.mjs --id ID --url URL [--url …] [--secret-env NAME] [--keep-address 0x…] [--licence-class C] [--out DIR]"); process.exit(2); }
  const licenceClass = one("--licence-class", "restricted");
  const secrets = all("--secret-env").map((n) => process.env[n]).filter(Boolean);
  const keep = all("--keep-address");
  const dir = outputDir(id, one("--out"), licenceClass);
  const rec = makeRecorder(globalThis.fetch, { secrets, keep });
  for (const u of urls) {
    const full = u.replace(/\$\{([A-Z0-9_]+)\}/g, (_, n) => process.env[n] ?? "");
    try { await rec.fetch(full); } catch (e) { console.error("failed:", requestIdentity("GET", full), e.message); }
  }
  const entries = rec.entries();
  const left = scrubCapture(entries, { secrets, originals: rec.originals() });
  if (left.length) throw new Error("recorder: unpseudonymised addresses remain");
  const { files } = recordedManifest(id, entries, { licenceClass });
  mkdirSync(dir, { recursive: true });
  for (const [n, b] of Object.entries(files)) writeFileSync(path.join(dir, n), b);
  console.log(`wrote ${entries.length} entries to ${dir} (licence class ${licenceClass})`);
}
