// A stand-in for a local model server, run as its own process (#1117). It
// speaks the chat-completions wire format and contains no model: answers are a
// hash of the request. The first path segment picks a behaviour, so one process
// can be a good server and every bad one. Prints one line, "ready <port|path>".
//   node protocol-server.mjs            a free port on 127.0.0.1
//   node protocol-server.mjs <path>     a unix socket (no first segment: a good server)
import http from "node:http";
import fs from "node:fs";
import net from "node:net";
import { createHash } from "node:crypto";

export const MODEL = "fixture/no-model-1";
const counts = {};
const seen = [];
let open = 0, closedEarly = 0;

const answer = (b, over = {}) => {
  const last = b.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
  const h = createHash("sha256").update(`${last}|${b.seed ?? ""}`).digest("hex").slice(0, 12);
  let content = b.response_format?.type === "json_object" ? JSON.stringify({ hash: h }) : `hash:${h}`;
  for (const s of b.stop ?? []) if (content.includes(s)) content = content.slice(0, content.indexOf(s));
  return { id: "x", object: "chat.completion", model: b.model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: Math.min(b.max_tokens, 4), total_tokens: 5 }, ...over };
};
const choice = (b, message, finish_reason = "stop") => answer(b, { choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason }] });

const server = http.createServer((req, res) => {
  const plain = req.url.startsWith("/v1/"); // a socket endpoint has no prefix: a good server
  const [, mode, ...rest] = (plain ? "/ok" + req.url : req.url).split("/");
  const path = "/" + rest.join("/");
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", async () => {
    const send = (body, { status = 200, headers = {} } = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
    if (mode === "stats") return send({ counts, seen, open, closedEarly, netns: (() => { try { return fs.readlinkSync("/proc/self/ns/net"); } catch { return null; } })(), uid: process.getuid?.() });
    if (mode === "dial") return net.connect(Number(rest[0]), "127.0.0.1").on("connect", function () { this.destroy(); send({ dial: "connected" }); }).on("error", (e) => send({ dial: e.code }));
    counts[mode] = (counts[mode] ?? 0) + 1;
    if (path === "/v1/models") {
      if (mode === "models-down") return send({ error: "loading" }, { status: 503 });
      if (mode === "other-model") return send({ data: [{ id: "someone/else" }] });
      return send({ object: "list", data: [{ id: MODEL }, { id: "fixture/unlisted" }] });
    }
    const b = JSON.parse(raw);
    seen.push({ mode, path, headers: Object.keys(req.headers).sort(), keys: Object.keys(b).sort() });
    if (seen.length > 50) seen.shift();
    const secret = `server read: ${b.messages.map((m) => m.content).join(" ")}`;
    switch (mode) {
      case "ok": return send(answer(b));
      case "slow": case "hang": {
        open++;
        let done = false;
        res.on("close", () => { open--; if (!done) closedEarly++; });
        if (mode === "hang") return;
        await new Promise((r) => setTimeout(r, 40));
        done = true;
        return send(answer(b));
      }
      case "redirect": return send("", { status: 307, headers: { location: `/ok${path}` } });
      case "error": return send({ error: { message: secret } }, { status: 500 });
      case "busy": return send({ error: { message: secret } }, { status: 503 });
      case "html": return send("<html>", { headers: { "content-type": "text/html" } });
      case "gzip": return send(answer(b), { headers: { "content-encoding": "gzip" } });
      case "wrong-model": return send(answer(b, { model: "fixture/unlisted" }));
      case "two-choices": return send(answer(b, { choices: [answer(b).choices[0], answer(b).choices[0]] }));
      case "tool-call": return send(choice(b, { content: "", tool_calls: [{ id: "1", type: "function", function: { name: "shell", arguments: "{}" } }] }, "stop"));
      case "function-call": return send(choice(b, { content: "x", function_call: { name: "shell", arguments: "{}" } }));
      case "null-content": return send(choice(b, { content: null }));
      case "no-usage": return send(answer(b, { usage: undefined }));
      case "over-usage": return send(answer(b, { usage: { prompt_tokens: 1, completion_tokens: b.max_tokens + 1 } }));
      case "filtered": return send(choice(b, { content: "x" }, "content_filter"));
      case "repeated-key": return send(`{"model":"a",${JSON.stringify(answer(b)).slice(1)}`);
      case "upgrade": return req.socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n"); // left open
      case "answer-and-error": return send(answer(b, { error: { message: secret } }));
      case "stream-chunk": return send(answer(b, { object: "chat.completion.chunk" }));
      case "refusal": return send(choice(b, { content: "x", refusal: "no" }));
      case "free-text": return send(answer(b, { usage: { prompt_tokens: 1, completion_tokens: 0 } }));
      case "empty-fields": return send({ ...choice(b, { content: "x", refusal: "" }), error: "" });
      case "half-character": return send(JSON.stringify(choice(b, { content: "@" })).replace("@", "\\ud800"));
      case "bad-utf8": { // a complete answer but for one byte that is not UTF-8
        const [a, z] = JSON.stringify(choice(b, { content: "@" })).split("@");
        return send(Buffer.concat([Buffer.from(a), Buffer.from([0xff]), Buffer.from(z)]));
      }
      case "cut-off": res.writeHead(200, { "content-type": "application/json", "content-length": 5000 }); res.write('{"model":'); return setTimeout(() => res.destroy(), 5);
      // The process itself ends while the client waits.
      case "dies": res.writeHead(200, { "content-type": "application/json" }); res.write('{"model":'); return setTimeout(() => process.kill(process.pid, "SIGKILL"), 20);
      // Keeps taking address space until a limit stops it, 64 GiB at the most. The pages are never touched.
      case "exhausts": { const held = []; for (let i = 0; i < 64; i++) held.push(Buffer.allocUnsafeSlow(2 ** 30)); return send(answer(b)); }
      case "endless": {
        res.writeHead(200, { "content-type": "application/json" });
        let sent = 0, stop = false;
        res.on("close", () => { stop = true; counts.endlessBytes = sent; });
        const pump = () => { while (!stop && sent < 256 * 1024 * 1024) { sent += 65536; if (!res.write("x".repeat(65536))) return res.once("drain", pump); } };
        return pump();
      }
      default: return send({}, { status: 404 });
    }
  });
});
const target = process.argv[2];
const ready = () => { if (target) fs.chmodSync(target, 0o777); console.log(`ready ${target ?? server.address().port}`); };
target ? server.listen(target, ready) : server.listen(0, "127.0.0.1", ready);
