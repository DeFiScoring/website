// INT-049 (#1117): the local HTTP provider against a real separate process.
//
// The other runtime suite uses in-process mocks. Here a child process speaks
// the wire format over a TCP loopback port and a unix socket, so connection
// handling, limits, aborts and refusals run for real. That process holds no
// model (test/fixtures/intel-runtime/protocol-server.mjs): nothing here is a
// result about a model. The last part runs it inside the INT-061 sandbox, with
// no network, reached only through a socket in its output folder.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHttpProvider, parseEndpoint } from "../tools/intel/runtime/http-provider.mjs";
import { createRuntime } from "../tools/intel/runtime/runtime.mjs";
import { runProviderContract, CONTRACT_CHECKS } from "../tools/intel/runtime/contract-suite.mjs";
import * as S from "../tools/intel/sandbox/sandbox.mjs";
import * as C from "../tools/intel/sandbox/canaries.mjs";

const SERVER = fileURLToPath(new URL("./fixtures/intel-runtime/protocol-server.mjs", import.meta.url));
const MODEL = "fixture/no-model-1";
const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)?.slice(0, 600)}` : ""}`);
}
const throws = (fn) => { try { fn(); return null; } catch (e) { return e; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const models = [{ id: MODEL, context_tokens: 4096, max_output_tokens: 1024, features: ["chat", "json-output", "seed-determinism", "stop-sequences"] }];

const children = [];
function start(args = []) {
  const p = spawn(process.execPath, [SERVER, ...args], { stdio: ["ignore", "pipe", "inherit"], env: {} });
  children.push(p);
  return new Promise((resolve, reject) => { p.once("error", reject); p.once("exit", () => reject(new Error("server ended"))); p.stdout.once("data", (d) => resolve(String(d).trim().split(" ")[1])); });
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-http-"));

try {
  const port = await start();
  const at = (mode) => `http://127.0.0.1:${port}/${mode}`;
  const logs = [];
  const runtime = (mode, extra = {}) => createRuntime({ providers: [createHttpProvider({ id: "local", endpoint: at(mode), models })], authorizeModel: (_, m) => m === MODEL, log: (e) => logs.push(e), ...extra });
  const base = { model: MODEL, messages: [{ role: "user", content: "PROMPT-CANARY" }], max_output_tokens: 16 };
  const stats = () => new Promise((r) => http.get(at("stats"), (res) => { let s = ""; res.on("data", (c) => { s += c; }); res.on("end", () => r(JSON.parse(s))); }));

  /* ---------- the provider contract, over a real connection ---------- */
  for (const [label, endpoint] of [["TCP on 127.0.0.1", at("ok")], ["TCP on localhost", `http://localhost:${port}/ok/`], ["a slow server", at("slow")]]) {
    const r = await runProviderContract(createHttpProvider({ id: "local", endpoint, models }));
    check(`contract: ${label} passes all ${CONTRACT_CHECKS.length} checks`, r.length === CONTRACT_CHECKS.length && r.every((x) => x.ok), r.filter((x) => !x.ok));
  }
  const good = await runtime("ok").generate({ ...base, seed: 3, stop: ["zz"], temperature: 0.5 });
  check("an answer comes back with its text, finish reason and token counts", good.ok && /^hash:[0-9a-f]{12}$/.test(good.result.text) && good.result.finish_reason === "stop" && good.result.usage.output_tokens === 4, good);
  const s1 = await stats();
  const last = s1.seen.at(-1);
  check("the request holds only the documented fields and headers", last.keys.join() === "max_tokens,messages,model,n,seed,stop,stream,temperature"
    && last.headers.join() === "accept,accept-encoding,connection,content-length,content-type,host", last);

  /* ---------- bad answers ---------- */
  const code = async (mode, req = base, opts) => (await runtime(mode).generate(req, opts)).error?.code ?? "accepted";
  const want = { redirect: "provider-error", error: "provider-error", busy: "provider-unavailable", "models-down": "provider-unavailable", "other-model": "provider-unavailable", html: "malformed-output", gzip: "malformed-output",
    "wrong-model": "malformed-output", "two-choices": "malformed-output", "tool-call": "malformed-output", "function-call": "malformed-output", "null-content": "malformed-output", "no-usage": "malformed-output",
    "over-usage": "malformed-output", filtered: "malformed-output", "repeated-key": "malformed-output", "bad-utf8": "malformed-output", "cut-off": "provider-unavailable", endless: "malformed-output",
    upgrade: "provider-error", "answer-and-error": "malformed-output", "stream-chunk": "malformed-output", refusal: "malformed-output", "free-text": "malformed-output", "half-character": "malformed-output" };
  for (const [mode, expected] of Object.entries(want)) { const got = await code(mode); check(`a ${mode} answer is ${expected}`, got === expected, got); }
  check("an empty refusal or error field beside an answer is not a refusal", (await runtime("empty-fields").generate(base)).ok);
  let s2 = await stats();
  // The server records the count when it sees the connection close, which can be after our answer.
  for (let i = 0; i < 100 && !Number.isInteger(s2.counts.endlessBytes); i++) { await new Promise((r) => setTimeout(r, 50)); s2 = await stats(); }
  check("a redirect is not followed", s2.counts.redirect === 2 && !s2.seen.some((x, i) => x.mode === "ok" && s2.seen[i - 1]?.mode === "redirect"), s2.counts);
  check("an endless answer is cut off near the limit, not read to the end", Number.isInteger(s2.counts.endlessBytes) && s2.counts.endlessBytes < 8 * 1024 * 1024, s2.counts.endlessBytes ?? "never recorded");
  const leaked = JSON.stringify([await runtime("error").generate(base), await runtime("busy").generate(base)]);
  check("no error returned to the caller holds the server's text or the prompt", !/PROMPT-CANARY|server read/.test(leaked) && !/PROMPT-CANARY|server read/.test(JSON.stringify(logs)), leaked);

  /* ---------- gates come before the connection ---------- */
  const before = (await stats()).counts.ok;
  const denied = await runtime("ok", { authorizeModel: () => false }).generate(base);
  check("an unapproved model is refused before the server is contacted", denied.error?.code === "model-not-approved" && (await stats()).counts.ok === before, denied);
  const unlisted = await runtime("ok", { authorizeModel: () => true }).generate({ ...base, model: "fixture/unlisted" });
  check("a model the server lists but the host did not declare is refused", unlisted.error?.code === "model-unsupported", unlisted);

  /* ---------- cancellation and deadline ---------- */
  const ctl = new AbortController();
  const pending = runtime("hang").generate(base, { signal: ctl.signal });
  await sleep(60);
  const during = await stats();
  ctl.abort();
  const cancelled = await pending; await sleep(40);
  const after = await stats();
  check("an abort returns cancelled and closes the connection at the server", during.open === 1 && cancelled.error?.code === "cancelled" && after.open === 0 && after.closedEarly === during.closedEarly + 1, [during, after]);
  const late = await runtime("hang").generate({ ...base, deadline_ms: 50 }); await sleep(40);
  check("a deadline returns timeout and closes the connection at the server", late.error?.code === "timeout" && (await stats()).open === 0, late);

  /* ---------- where it may connect ---------- */
  const refused = ["http://127.0.0.1", "https://127.0.0.1:1", "http://127.0.0.1:1/?x=1", "http://127.0.0.1:1/#x", "http://10.0.0.1:1", "http://0.0.0.0:1", "http://localhost.example:1", "http://user:pass@127.0.0.1:1", "http://[::ffff:10.0.0.1]:1", "http://169.254.169.254:80", "unix:relative", "ftp://127.0.0.1:1", "", undefined];
  const accepted = refused.filter((e) => !(throws(() => createHttpProvider({ id: "x", endpoint: e, models })) instanceof TypeError));
  check(`${refused.length} endpoints that are not loopback, or are ambiguous, are refused when the provider is made`, accepted.length === 0, accepted);
  check("a stated port 80 is accepted, an unstated one is not", parseEndpoint("http://127.0.0.1:80/v").port === 80 && ["http://localhost", "http://localhost/", "http://[::1]/v", "http://localhost/a:80/"].every((e) => throws(() => parseEndpoint(e))));
  check("localhost is dialled as 127.0.0.1, not looked up", parseEndpoint("http://localhost:9/v").host === "127.0.0.1" && parseEndpoint("http://[::1]:9").host === "::1");
  check("models without limits or with unknown features are refused", [undefined, [], [{ id: MODEL }], [{ ...models[0], features: ["telepathy"] }]].every((m) => throws(() => createHttpProvider({ id: "x", endpoint: at("ok"), models: m })) instanceof TypeError));
  let proxied = 0;
  const proxy = net.createServer((s) => { proxied++; s.destroy(); });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const saved = { ...process.env }, url = `http://127.0.0.1:${proxy.address().port}`;
  Object.assign(process.env, { HTTP_PROXY: url, http_proxy: url, ALL_PROXY: url, NODE_USE_ENV_PROXY: "1", NO_PROXY: "", no_proxy: "" });
  const direct = await runtime("ok").generate(base);
  for (const k of ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "NODE_USE_ENV_PROXY", "NO_PROXY", "no_proxy"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  proxy.close();
  check("proxy settings in the environment are not used", direct.ok && proxied === 0, [direct, proxied]);
  // A server killed halfway through an answer: never the half that arrived.
  const own = await start();
  const dying = await createRuntime({ providers: [createHttpProvider({ id: "local", endpoint: `http://127.0.0.1:${own}/dies`, models })], authorizeModel: () => true }).generate(base);
  check("a server killed halfway through its answer gives an error, not the half that arrived", !dying.ok && ["provider-unavailable", "malformed-output", "provider-error"].includes(dying.error?.code) && !dying.result, dying);

  children[0].kill(); await sleep(50);
  check("a server that has gone is provider-unavailable", (await code("ok")) === "provider-unavailable");

  /* ---------- a unix socket ---------- */
  const sock = path.join(tmp, "rt.sock");
  await start([sock]);
  const bySocket = await runProviderContract(createHttpProvider({ id: "s", endpoint: `unix:${sock}`, models }));
  check("contract: a unix socket passes all 10 checks", bySocket.length === CONTRACT_CHECKS.length && bySocket.every((x) => x.ok), bySocket.filter((x) => !x.ok));
  const missing = await createRuntime({ providers: [createHttpProvider({ id: "s", endpoint: `unix:${tmp}/absent.sock`, models })], authorizeModel: () => true }).generate(base);
  check("a socket that is not there is provider-unavailable", missing.error?.code === "provider-unavailable", missing);

  /* ---------- the server inside the sandbox (#1129) ---------- */
  const trial = S.detectBackend("linux-namespaces").available ? await S.run(S.defaultPolicy(), ["/usr/bin/true"]) : null;
  if (trial?.status !== "completed") console.log("        live: linux-namespaces unusable here; the sandboxed server was NOT run");
  else {
    const host = await C.prepareHost();
    const listener = net.createServer((c) => c.destroy());
    try {
      await new Promise((r) => listener.listen(0, "127.0.0.1", r));
      fs.copyFileSync(SERVER, path.join(host.workspace, "server.mjs"));
      const stop = new AbortController();
      // Address space, not memory: Node's HTTP stack reserves more than the default 4 GiB.
      const boxed = S.run(C.canaryPolicy(host, { filesystem: { output: host.output }, process: { address_space_bytes: 32 * 2 ** 30 } }), [C.nodeReadonly().node, "/work/server.mjs", "/out/rt.sock"], { signal: stop.signal });
      const inside = path.join(host.output, "rt.sock");
      for (let i = 0; i < 100 && !fs.existsSync(inside); i++) await sleep(50);
      await sleep(50);
      const ask = (p) => new Promise((r) => http.get({ socketPath: inside, path: p }, (res) => { let t = ""; res.on("data", (c) => { t += c; }); res.on("end", () => r(JSON.parse(t))); }).on("error", (e) => r({ error: e.code })));
      const r = await runProviderContract(createHttpProvider({ id: "boxed", endpoint: `unix:${inside}`, models }));
      check("live: a server inside the sandbox passes all 10 checks through its socket", r.length === CONTRACT_CHECKS.length && r.every((x) => x.ok), r.filter((x) => !x.ok));
      const st = await ask("/stats"), dial = await ask(`/dial/${listener.address().port}`);
      check("live: that server runs as nobody, in a network namespace that is not the host's", st.uid === 65534 && /^net:/.test(st.netns) && st.netns !== fs.readlinkSync("/proc/self/ns/net"), st);
      check("live: it cannot reach a listener on the host's loopback", typeof dial.dial === "string" && dial.dial !== "connected", dial);
      // The same sandbox with a server that takes more address space than it may.
      const small = await C.prepareHost();
      try {
        fs.copyFileSync(SERVER, path.join(small.workspace, "server.mjs"));
        const greedy = S.run(C.canaryPolicy(small, { filesystem: { output: small.output }, process: { address_space_bytes: 32 * 2 ** 30 } }), [C.nodeReadonly().node, "/work/server.mjs", "/out/rt.sock"], {});
        const sock2 = path.join(small.output, "rt.sock");
        for (let i = 0; i < 100 && !fs.existsSync(sock2); i++) await sleep(50);
        await sleep(50);
        const took = await new Promise((r) => { const q = http.request({ socketPath: sock2, path: "/exhausts/x", method: "POST" }, (res) => { res.resume(); res.on("end", () => r(res.statusCode)); }); q.on("error", (e) => r(e.code)); q.end(JSON.stringify({ model: MODEL, max_tokens: 1, messages: [{ role: "user", content: "x" }] })); });
        const over = await greedy;
        const after = await createRuntime({ providers: [createHttpProvider({ id: "small", endpoint: `unix:${sock2}`, models })], authorizeModel: () => true }).generate(base);
        check("live: a server that goes over its memory limit ends without an answer, and the next request is provider-unavailable", took !== 200 && over.ok === false && over.status === "completed" && after.error?.code === "provider-unavailable", [took, over.status, over.exit_code, after]);
      } finally { await small.close(); }
      stop.abort();
      const ended = await boxed;
      const gone = await createRuntime({ providers: [createHttpProvider({ id: "boxed", endpoint: `unix:${inside}`, models })], authorizeModel: () => true }).generate(base);
      check("live: ending the sandbox ends the server; the next request is provider-unavailable", ended.status === "aborted" && gone.error?.code === "provider-unavailable", [ended.status, gone]);
    } finally { listener.close(); await host.close(); }
  }
} finally {
  for (const p of children) p.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
