// Test only: one run of the real INT-028 client in its own process, so that the
// test can really kill it. Options come as JSON on argv[2]; the token from the
// environment, as in real use. die: stop with SIGKILL when that step begins.
// dieAtWrite: before the nth call that changes a file.
import fs from "node:fs";
import { createSyncClient, httpTransport } from "../../../../tools/intel/lib/sync-client.mjs";
import { revocationHooks } from "../../../../tools/intel/lib/revocation.mjs";

const o = JSON.parse(process.argv[2]);
if (o.dieAtWrite) {
  let n = 0;
  for (const f of ["openSync", "writeSync", "writeFileSync", "fsyncSync", "closeSync", "renameSync", "linkSync", "rmSync", "unlinkSync", "mkdirSync"]) {
    const real = fs[f];
    fs[f] = (...a) => { if (++n === o.dieAtWrite) process.kill(process.pid, "SIGKILL"); return real(...a); };
  }
}
const transport = httpTransport({ baseUrl: o.url, token: process.env.INTEL_SYNC_TOKEN, timeoutMs: 5000 });
const faults = o.die ? (step) => { if (step === o.die) process.kill(process.pid, "SIGKILL"); } : null;
const c = createSyncClient({ root: o.root, keyring: o.keyring, channel: o.channel, transport, faults, now: () => Date.now() + (o.skew ?? 0), revocation: revocationHooks({ keyring: o.keyring, channel: o.channel, root: o.root }) });
const sync = o.read ? null : await c.sync();
const found = await c.search("repair");
process.stdout.write(JSON.stringify({ sync, status: await c.status(), ids: (found.hits ?? []).map((h) => h.record_id).sort(), reason: found.reason ?? null }) + "\n");
