// The release Worker, `intel-release` (INT-028, #1096; T17).
//
// Serves the signed release channel, read only, to the local sync client:
// three GET paths and nothing else (tools/intel/lib/release-read.mjs). It holds
// one bucket, so taking it over shows signed releases and can delay them, but
// cannot forge one: clients verify the signature, the generation and every
// digest themselves.
//
// Built and tested locally only. No Wrangler config, no bucket and no deploy
// path exist: the owner left the release bucket unbound on 2026-12-22, and it
// stays listed under planned_workers in ../contracts/bindings.v1.json. The
// kill switch does not reach it, because INT-006 keeps release.read and
// revocation.read on in every state: a stopped pipeline must still revoke.
//
// It imports nothing outside tools/intel (threat T15).
import IDENTITIES from "../contracts/identities.v1.json" with { type: "json" };
import { createLogger } from "../lib/redaction.js";
import { handleReleaseRead } from "../lib/release-read.mjs";
import { loadTokenList, matchToken } from "../lib/token-list.mjs";

export const RELEASE_ENV = Object.freeze(["INTEL_RELEASES", "INTEL_ENVIRONMENT", "INTEL_SYNC_TOKEN_HASHES"]);
const ENVIRONMENTS = Object.freeze(["intel-production", "intel-staging", "intel-local"]);
const CREDENTIAL = IDENTITIES.identities.sync.credentials[0];

const log = createLogger((l) => console.log(l));
const plain = (status, text, headers = {}) => new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers } });

export default {
  async fetch(request, env) {
    const ok = env != null && Object.keys(env).every((n) => RELEASE_ENV.includes(n)) && ENVIRONMENTS.includes(env.INTEL_ENVIRONMENT) && env.INTEL_RELEASES != null;
    const list = ok ? loadTokenList(env.INTEL_SYNC_TOKEN_HASHES, { owner: "client", credential: CREDENTIAL }) : null;
    if (!list) { log("release.read", { status: 503, code: "misconfigured" }); return plain(503, "misconfigured"); }
    const who = await matchToken(list, request.headers.get("authorization"), Date.now(), "client");
    let res;
    try {
      res = await handleReleaseRead(request, {
        tokenHashes: who ? [list[who.key_id].sha256] : [],
        getObject: async (key) => { const o = await env.INTEL_RELEASES.get(key); return o && new Uint8Array(await o.arrayBuffer()); },
      });
    } catch { res = plain(503, "unavailable"); }
    log("release.read", { status: res.status });
    return res;
  },
};
