/* Local HTTP runtime provider for INT-049 (#1117).
 *
 * Internal engineering-intelligence system only; never customer-facing.
 *
 * Connects intel.runtime.v1 to a runtime process the host already started on
 * this machine, over the chat-completions wire format that local servers share
 * (GET <base>/v1/models, POST <base>/v1/chat/completions, no streaming). It
 * installs, starts and downloads nothing, and passing its tests says nothing
 * about any model: the fixture server in the tests contains none.
 *
 *   createHttpProvider({ id, endpoint, models })
 *     endpoint  http:// on 127.0.0.1, [::1] or localhost with an explicit port,
 *               or unix:/absolute/path of a socket
 *     models    what the host has checked about each model, in the shape of
 *               capabilities().models. The server is never asked for limits or
 *               features; it only has to list the model.
 *
 * What it guarantees:
 *   - It connects to a loopback address or the named socket and nothing else.
 *     "localhost" is dialled as 127.0.0.1, so a hosts file or resolver cannot
 *     move it. The agent is its own, so proxy settings in the environment do
 *     not apply. A redirect is an error and is never followed.
 *   - The request holds the model, the messages and the generation settings.
 *     No credential, header or path comes from the caller or the environment.
 *   - The answer is bounded while it is read, decoded as strict UTF-8, parsed
 *     without repeated keys, and must be one assistant text answer from the
 *     model that was asked for. A tool call is refused, not run.
 *   - An abort closes the connection, so the server can stop working.
 *   - Errors carry a code and an HTTP status at most, never the server's text.
 *
 * What it cannot check: which weights or revision the server loaded. The name
 * is the server's word; the registry (#1119) and the host that starts the
 * server are where the revision is pinned.
 */
import http from "node:http";
import { isLoopbackEndpoint, LIMITS, RUNTIME_CONTRACT, RuntimeError, validateCapabilities } from "./runtime.mjs";
import { parseUnambiguous } from "../lib/unambiguous-json.js";

/* JSON can spend six bytes on one ("\u0000"), and the envelope needs some room. */
const ENVELOPE_BYTES = 64 * 1024;
const bodyLimit = (tokens) => tokens * LIMITS.max_output_bytes_per_token * 6 + ENVELOPE_BYTES;
const MODELS_BYTES = 1024 * 1024;
const LOOPBACK_ADDRESS = /^(?:127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3})$/;
const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o);

/* Where to connect: { host, port, prefix } or { socketPath, prefix }. Throws on anything else. */
export function parseEndpoint(endpoint) {
  const bad = (why) => { throw new TypeError(`endpoint: ${why}`); };
  if (!isLoopbackEndpoint(endpoint)) bad("not a loopback address or a unix socket");
  if (endpoint.startsWith("unix:")) return { socketPath: endpoint.slice(5), prefix: "" };
  const u = new URL(endpoint);
  if (u.protocol !== "http:") bad("only http is supported on loopback");
  // URL drops ":80", the default for http, so look at what was written.
  if (!/^http:\/\/[^/]*:\d+(?:\/|$)/i.test(endpoint)) bad("the port must be stated");
  if (u.search || u.hash) bad("no query or fragment");
  return { host: u.hostname === "[::1]" ? "::1" : "127.0.0.1", port: Number(u.port || 80), prefix: u.pathname.replace(/\/+$/, "") };
}

export function createHttpProvider({ id, endpoint, models } = {}) {
  const at = parseEndpoint(endpoint);
  const declared = validateCapabilities({ contract: RUNTIME_CONTRACT, models });
  if (declared.errors) throw new TypeError(`models: ${declared.errors.join("; ")}`);
  const known = [...declared.models.values()].map((m) => Object.freeze({ ...m }));

  /* One exchange on a new connection. Resolves to the parsed JSON body. */
  function exchange(method, path, body, limit, signal) {
    return new Promise((resolve, reject) => {
      const stop = (code, message) => { reject(new RuntimeError(code, message)); req.destroy(); };
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = http.request({
        method, path: at.prefix + path, signal,
        ...(at.socketPath ? { socketPath: at.socketPath } : { host: at.host, port: at.port }),
        agent: new http.Agent({ keepAlive: false }),
        headers: { host: "localhost", accept: "application/json", "accept-encoding": "identity", connection: "close",
          ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}) },
      });
      req.on("socket", (s) => s.once("connect", () => {
        if (!at.socketPath && !LOOPBACK_ADDRESS.test(s.remoteAddress ?? "")) stop("provider-error", "connected to an address that is not loopback");
      }));
      req.on("error", (e) => reject(signal?.aborted ? new RuntimeError("cancelled", "aborted")
        : new RuntimeError(["ECONNREFUSED", "ENOENT", "EACCES", "ECONNRESET", "EPIPE"].includes(e?.code) ? "provider-unavailable" : "provider-error", "the local server could not be reached")));
      // A 101 answer ends the request without a response event.
      req.on("upgrade", () => stop("provider-error", "HTTP 101"));
      req.on("response", (res) => {
        if (res.statusCode === 503) return stop("provider-unavailable", "HTTP 503");
        if (res.statusCode !== 200) return stop("provider-error", `HTTP ${res.statusCode}`);
        if (!/^application\/json\s*(?:;|$)/i.test(res.headers["content-type"] ?? "")) return stop("malformed-output", "the answer is not JSON");
        if (!["", "identity"].includes((res.headers["content-encoding"] ?? "").toLowerCase())) return stop("malformed-output", "the answer is compressed");
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size > limit) stop("malformed-output", "the answer is larger than the request allows");
          else chunks.push(c);
        });
        res.on("error", () => reject(signal?.aborted ? new RuntimeError("cancelled", "aborted") : new RuntimeError("provider-unavailable", "the answer was cut off")));
        res.on("end", () => {
          if (!res.complete) return reject(new RuntimeError("provider-unavailable", "the answer was cut off"));
          try { resolve(parseUnambiguous(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))); }
          catch { reject(new RuntimeError("malformed-output", "the answer is not unambiguous JSON")); }
        });
      });
      req.end(payload ?? undefined);
    });
  }

  async function capabilities({ signal } = {}) {
    const list = await exchange("GET", "/v1/models", undefined, MODELS_BYTES, signal);
    if (!plain(list) || !Array.isArray(list.data)) throw new RuntimeError("malformed-output", "no model list");
    const served = new Set(list.data.map((m) => (plain(m) ? m.id : undefined)));
    const present = known.filter((m) => served.has(m.id));
    if (!present.length) throw new RuntimeError("provider-unavailable", "the server lists none of the declared models");
    return { contract: RUNTIME_CONTRACT, models: present.map((m) => ({ ...m, features: [...m.features] })) };
  }

  async function generate(call, { signal } = {}) {
    const answer = await exchange("POST", "/v1/chat/completions", {
      model: call.model, messages: call.messages.map(({ role, content }) => ({ role, content })),
      max_tokens: call.max_output_tokens, temperature: call.temperature, stream: false, n: 1,
      ...(call.seed === undefined ? {} : { seed: call.seed }),
      ...(call.stop?.length ? { stop: [...call.stop] } : {}),
      ...(call.response_format === "json" ? { response_format: { type: "json_object" } } : {}),
    }, bodyLimit(call.max_output_tokens), signal);
    const malformed = (why) => { throw new RuntimeError("malformed-output", why); };
    if (!plain(answer)) malformed("the answer is not an object");
    if (answer.error != null && answer.error !== "") malformed("the answer also reports an error");
    if (answer.object !== undefined && answer.object !== "chat.completion") malformed("the answer is not a whole completion");
    if (answer.model !== call.model) malformed("the answer names another model");
    if (!Array.isArray(answer.choices) || answer.choices.length !== 1 || !plain(answer.choices[0])) malformed("there must be one choice");
    const { message, finish_reason } = answer.choices[0];
    if (!plain(message) || message.role !== "assistant" || typeof message.content !== "string") malformed("there must be one assistant text message");
    if (message.refusal != null && message.refusal !== "") malformed("the answer is a refusal");
    if (!message.content.isWellFormed()) malformed("the text holds half a character");
    if (message.function_call != null || (message.tool_calls != null && !(Array.isArray(message.tool_calls) && message.tool_calls.length === 0))) malformed("the answer asks for a tool call");
    if (!plain(answer.usage)) malformed("usage is missing");
    if (answer.usage.completion_tokens === 0 && message.content !== "") malformed("text without output tokens");
    return { text: message.content, finish_reason, usage: { prompt_tokens: answer.usage.prompt_tokens, output_tokens: answer.usage.completion_tokens } };
  }

  return { id, locality: "loopback", endpoint, capabilities, generate };
}
