// The sandbox as static files (#1883). The site build writes them to
// /developers/chain-history/ only when `history_sandbox` is on. It is off.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { CHAINS, ERRORS, NOT_INCLUDED } from "../chain-history-spec.mjs";
import { METHODS } from "../../tools/history/gateway/request.js";
import { ACTIONS, ROLES } from "../../tools/history/account/roles.js";
import { adviceFor } from "../../tools/history/account/support.js";
import { CHAIN_TYPES, historyDecision } from "../../worker/lib/history/commercial-policy.js";
import { ACTION, ADVICE } from "./words.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const POLICY_CHAIN = { 1: "ethereum", 10: "optimism", 8453: "base", 42161: "arbitrum", 137: "polygon" };

/** What the committed rights record (#1872) allows per network. It is asked, so the page cannot claim more. */
export function realHtml(policy, now) {
  // The page is static, so a right that ends later still shows until the next build. The date says so.
  return `<li>Checked against the rights record on ${new Date(now).toISOString().slice(0, 10)}, when this page was built.</li>\n          ` + CHAINS.map((c) => {
    const ok = Object.entries(policy.sources).some(([source, s]) => s.chains.includes(POLICY_CHAIN[c.id]) && CHAIN_TYPES.some((data_type) => METHODS.some((method) =>
      historyDecision(policy, { environment: "production", chain: POLICY_CHAIN[c.id], tenant_use: "personal", territory: "CH", delivery: "response", parts: [{ source, method, data_type }], store: null }, now).permitted)));
    // Rights alone do not open a network, so this never says "available".
    return `<li><strong>${esc(c.name)}:</strong> ${ok ? "right on record, not switched on" : "blocked. No right to sell this data is on record"}.</li>`;
  }).join("\n          ");
}
export function freeHtml() {
  const groups = Map.groupBy(Object.entries(ERRORS), ([code]) => adviceFor(code));
  return ["change_or_ask", "try_again_later", "repeat_same_key"].map((k) => `<details><summary>${esc(ADVICE[k])}</summary><ul>${groups.get(k).map(([code, e]) => `<li><code>${esc(code)}</code> ${esc(e.meaning)}</li>`).join("")}</ul></details>`).join("\n        ");
}
export function rolesHtml() {
  return `<ul>${Object.entries(ACTIONS).map(([a, who]) => `<li><strong>${esc(ACTION[a])}:</strong> ${who.length === ROLES.length ? "everyone" : who.join(" and ")}.</li>`).join("")}</ul>`;
}

// The sample chain uses node:crypto and the byte count of Buffer, which a browser does not have.
const BYTES = "(() => { globalThis.Buffer ??= { byteLength: (t) => new TextEncoder().encode(t).length }; })();";
const browserHash = { name: "browser-hash", setup(b) {
  b.onResolve({ filter: /^node:crypto$/ }, () => ({ path: "hash", namespace: "sample" }));
  b.onLoad({ filter: /.*/, namespace: "sample" }, () => ({ resolveDir: fileURLToPath(new URL(".", import.meta.url)), contents: `import { sha256 } from "@noble/hashes/sha2.js"; import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
    export const createHash = () => { let text = ""; const h = { update(t) { text += t; return h; }, digest: () => bytesToHex(sha256(utf8ToBytes(text))) }; return h; };` }));
} };

/** [name, content type, contents] for index.html, sandbox.css and sandbox.js. */
export async function historySandboxFiles({ now = Date.now() } = {}) {
  const [html, base, own, policy, app] = await Promise.all([
    read("index.html"), read("../developer-sandbox/sandbox.css"), read("sandbox.css"), read("../../docs/decisions/commercial-history-rights.json").then(JSON.parse),
    build({ entryPoints: [fileURLToPath(new URL("app.mjs", import.meta.url))], bundle: true, platform: "browser", target: "es2022", minify: true, write: false, legalComments: "none", plugins: [browserHash], banner: { js: BYTES } }),
  ]);
  const parts = { REAL: realHtml(policy, now), FREE: freeHtml(), ROLES: rolesHtml(), LEFTOUT: NOT_INCLUDED.map((t) => `<li>${esc(t)}</li>`).join("") };
  return [
    ["index.html", "text/html; charset=utf-8", html.replace(/<!--([A-Z]+)-->/g, (marker, name) => parts[name] ?? marker)],
    ["sandbox.css", "text/css; charset=utf-8", base + own],
    ["sandbox.js", "text/javascript; charset=utf-8", app.outputFiles[0].text],
  ];
}
