#!/usr/bin/env node
// tools/intel/local/sync.mjs: the local client of the release channel
// (INT-028 #1096, INT-029 #1097, INT-052 #1120).
//
//   node tools/intel/local/sync.mjs sync     CLIENT SOURCE
//   node tools/intel/local/sync.mjs rollback CLIENT SOURCE --to N
//   node tools/intel/local/sync.mjs status   CLIENT
//   node tools/intel/local/sync.mjs verify   CLIENT
//   node tools/intel/local/sync.mjs recover  CLIENT
//   node tools/intel/local/sync.mjs context  CLIENT --query TEXT --budget TOKENS --out FILE [--limit N]
//                                            [--repo DIR --trusted-ref REF] [--exclude-suspect]
//
//   CLIENT  --root DIR --keyring FILE --channel NAME
//   SOURCE  --workspace DIR | --url https://… [--token-env NAME]
//
// sync-client.mjs and revocation.mjs decide everything; this only gives them a
// source. A workspace is read through the release channel's own read handler,
// with a token made for this one run. A hosted channel needs https and a token
// from the environment (INTEL_SYNC_TOKEN unless named otherwise). Redirects are
// refused.
//
// `context` writes the assembled text to a new file, because that text is
// record text. The report holds the citations and what was left out, and why.
//
// `rollback` cannot choose. The library goes back only when the signed notice
// revokes the active generation and names the one to go back to, and only if
// this client still holds it. The command applies the notice, takes no new
// release, and says whether generation N is now active.
// Exit codes: 0 done, 1 refused or failed, 2 wrong usage.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { channelReader } from "../lib/channel-store.mjs";
import { assembleContext, citedLinesHoldAt } from "../lib/context.js";
import { handleReleaseRead, RELEASE_READ_PREFIX } from "../lib/release-read.mjs";
import { revocationHooks } from "../lib/revocation.mjs";
import { createSyncClient, httpTransport, PATHS } from "../lib/sync-client.mjs";
import { openSource } from "./passages.mjs";
import { readKeyring } from "./release.mjs";
import { openWorkspace, outsideGit, WorkspaceError } from "./workspace.mjs";

export const TOKEN_ENV = "INTEL_SYNC_TOKEN";
const refuse = (code, message) => { throw new WorkspaceError(code, message); };

/** For the commands that read only what this client holds. */
const NO_CHANNEL = Object.freeze({ get: async () => ({ ok: false, reason: "transport-unavailable" }) });

/** The releases bucket behind the real read handler, reached with the client's real transport. */
export function workspaceTransport(ws) {
  const token = randomBytes(32).toString("base64url"), tokenHashes = [createHash("sha256").update(token).digest("hex")];
  const getObject = channelReader(ws.buckets.releases);
  return httpTransport({ baseUrl: `https://workspace.invalid${RELEASE_READ_PREFIX}`, token, fetchImpl: (url, init) => handleReleaseRead(new Request(url, init), { tokenHashes, getObject }) });
}

/** The client over a directory of its own. */
export function openClient({ root, keyring, channel, transport = NO_CHANNEL, now, faults = null }) {
  const real = outsideGit(root, "the client's directory");
  return createSyncClient({ root: real, keyring, channel, transport, now, faults, revocation: revocationHooks({ keyring, channel, root: real }) });
}

/** Applies the signed notice and nothing else: the client is shown no release. */
async function rollback({ open, transport, to }) {
  const before = open(NO_CHANNEL).loadState();
  if (!before.ok) return { ok: false, reason: before.reason };
  const client = open({ get: async (rel, o) => (rel === PATHS.revocation ? transport.get(rel, o) : { ok: false, reason: "not-found" }) });
  const r = await client.sync(), after = client.loadState(), status = await client.status();
  // The run always ends without a release; only a refusal of the notice itself counts.
  if (r.reason !== "not-found") return { ok: false, reason: r.reason, serving: status };
  const active = after.state?.active?.generation ?? null;
  if (status.state === "ready" && active === to) return { ok: true, from: before.state.active?.generation ?? null, generation: active, serving: status };
  return { ok: false, reason: "not-named-by-notice", serving: status };
}

/** Every generation this client keeps, checked from its bytes again. */
async function verifyAll(client) {
  const s = client.loadState();
  if (!s.ok) return { ok: false, reason: s.reason };
  const generations = [];
  for (const ref of [s.state.active, ...s.state.retained].filter(Boolean)) {
    const o = await client.openGeneration(ref);
    generations.push({ generation: ref.generation, active: ref === s.state.active, ok: o.ok, ...(o.ok ? { objects: o.records.size } : { reason: o.reason }) });
  }
  const serving = await client.status();
  return { ok: serving.state === "ready" && generations.every((g) => g.ok), ...(serving.reason ? { reason: serving.reason } : {}), generations, serving };
}

async function context(client, o, env) {
  const file = path.join(outsideGit(path.dirname(path.resolve(o.out)), "the directory of the context file"), path.basename(o.out));
  if (fs.existsSync(file)) refuse("file-exists", "the context goes into a new file");
  let compatible = null, commit = null;
  if (o.repo) { const source = openSource({ repo: o.repo, trustedRef: o["trusted-ref"], env }); commit = source.tip; compatible = citedLinesHoldAt(source.snapshot(commit)); }
  const found = await client.search(o.query, { limit: o.limit ?? 20 });
  if (!found.ok) return { ok: false, reason: found.reason };
  const g = await client.contextGeneration();
  if (!g.ok) return { ok: false, reason: g.reason };
  // The publisher lists only records with a right for `rag`, and a right that ends arrives as a
  // revocation. What this client still serves is therefore permitted, for this use and no other.
  const live = new Set(g.generation.records.map((r) => r.record_id));
  const r = assembleContext({
    query: o.query, hits: found.hits.map((h, i) => ({ record_id: h.record_id, score: found.hits.length - i })), generation: g.generation, budget_tokens: o.budget,
    rights: (record, use) => use === "rag" && live.has(record.record_id), compatible, on_injection: o["exclude-suspect"] ? "exclude" : "flag",
  });
  if (!r.ok) return { ok: false, reason: r.code };
  fs.writeFileSync(file, r.text, { flag: "wx", mode: 0o600 });
  const { text, ok, ...report } = r;
  return { ok, ...report, revision: commit, out: file };
}

const USAGE = "usage: sync.mjs sync|rollback|status|verify|recover|context --root DIR --keyring FILE --channel NAME; sync and rollback: --workspace DIR | --url URL [--token-env NAME]; rollback --to N; context --query TEXT --budget TOKENS --out FILE [--limit N] [--repo DIR --trusted-ref REF] [--exclude-suspect]";
const CLIENT = ["root", "keyring", "channel"], SOURCE = ["workspace", "url", "token-env"];
const COMMANDS = { sync: [CLIENT, SOURCE], rollback: [[...CLIENT, "to"], SOURCE], status: [CLIENT, []], verify: [CLIENT, []], recover: [CLIENT, []], context: [[...CLIENT, "query", "budget", "out"], ["limit", "repo", "trusted-ref", "exclude-suspect"]] };

function parse(argv) {
  const names = [...new Set(Object.values(COMMANDS).flat(2))];
  const p = parseArgs({ args: argv, allowPositionals: true, options: Object.fromEntries(names.map((n) => [n, { type: n === "exclude-suspect" ? "boolean" : "string" }])) });
  const [cmd] = p.positionals, o = p.values, usage = () => { throw new Error("usage"); };
  if (p.positionals.length !== 1 || !Object.hasOwn(COMMANDS, cmd)) usage();
  const [need, may] = COMMANDS[cmd];
  if (need.some((n) => !o[n]) || Object.keys(o).some((n) => !need.includes(n) && !may.includes(n))) usage();
  if (may === SOURCE && (!o.workspace === !o.url || (o["token-env"] && !o.url))) usage();
  if (!o.repo !== !o["trusted-ref"]) usage();
  for (const n of ["to", "budget", "limit"]) if (o[n] !== undefined) o[n] = /^[1-9]\d{0,8}$/.test(o[n]) ? Number(o[n]) : usage();
  return [cmd, o];
}

/** deps.fetch stands in for a hosted channel; deps.faults(step) is the client's own hook to stop a run. */
export async function main(argv, { now = () => Date.now(), env = process.env, fetch = globalThis.fetch, faults = null } = {}) {
  let cmd, o, ws;
  try { [cmd, o] = parse(argv); } catch { return { code: 2, report: { status: "usage", message: USAGE } }; }
  try {
    const keyring = readKeyring(o.keyring);
    const open = (transport) => openClient({ root: o.root, keyring, channel: o.channel, transport, now, faults });
    let transport = NO_CHANNEL;
    if (o.workspace) { ws = openWorkspace(o.workspace, { now }); transport = workspaceTransport(ws); }
    if (o.url) {
      if (!/^https:\/\//i.test(o.url)) refuse("not-https", "a hosted channel is read over https only");
      const token = env[o["token-env"] ?? TOKEN_ENV];
      if (!token) refuse("no-token", `${o["token-env"] ?? TOKEN_ENV} is not set`);
      transport = httpTransport({ baseUrl: o.url, token, fetchImpl: fetch });
    }
    const client = open(transport);
    const r = cmd === "sync" ? { ...await client.sync(), serving: await client.status() }
      : cmd === "rollback" ? await rollback({ open, transport, to: o.to })
      : cmd === "status" ? await (async () => { const s = await client.status(); return { ok: s.state === "ready", ...s }; })()
      : cmd === "verify" ? await verifyAll(client)
      : cmd === "recover" ? { ...await client.recoverState(), next: "nothing is served until the next sync" }
      : await context(client, o, env);
    const { ok, ...report } = r;
    return { code: ok ? 0 : 1, report: { status: ok ? "ok" : "refused", ...report } };
  } catch (e) {
    return { code: 1, report: { status: "refused", error: e.code || "error", message: e.message } };
  } finally { ws?.close(); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, report } = await main(process.argv.slice(2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = code;
}
