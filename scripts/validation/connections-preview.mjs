// Loopback preview for the #868 Connections rehearsal. The browser bundle
// contains synthetic data and an in-memory MCP Worker. Nothing is deployed.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const dir = new URL("../../docs/design/issue-713/connections/", import.meta.url);

export async function startConnectionsPreview({ port = 0 } = {}) {
  const bundle = (path) => build({ entryPoints: [fileURLToPath(new URL(path, dir))], bundle: true, write: false, platform: "browser", format: "esm" });
  const [html, css, hosted, desktopHtml, desktop, offlineHtml, offline] = await Promise.all([
    readFile(new URL("index.html", dir)),
    readFile(new URL("connections.css", dir)),
    bundle("connections.js"), readFile(new URL("own-agent/index.html", dir)), bundle("own-agent/agent.js"),
    readFile(new URL("own-agent/offline-export/index.html", dir)), bundle("own-agent/offline-export/offline.js"),
  ]);
  const home = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>DeFi Scoring · Prototype home</title><h1>Research prototype · simulated data</h1><p><a href="/connections/">Connections</a></p></html>';
  const files = new Map([
    ["/", ["text/html; charset=utf-8", home]],
    ["/connections/", ["text/html; charset=utf-8", html]],
    ["/connections/connections.css", ["text/css; charset=utf-8", css]],
    ["/connections/connections.js", ["text/javascript; charset=utf-8", hosted.outputFiles[0].contents]],
    ["/connections/own-agent/", ["text/html; charset=utf-8", desktopHtml]],
    ["/connections/own-agent/agent.js", ["text/javascript; charset=utf-8", desktop.outputFiles[0].contents]],
    ["/connections/own-agent/offline-export/", ["text/html; charset=utf-8", offlineHtml]],
    ["/connections/own-agent/offline-export/offline.js", ["text/javascript; charset=utf-8", offline.outputFiles[0].contents]],
  ]);
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const entry = files.get(path);
    if (!entry || req.method !== "GET") { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": entry[0], "cache-control": "no-store",
      "content-security-policy": "default-src 'self'; connect-src 'none'; object-src 'none'; frame-ancestors 'none'" }).end(entry[1]);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { url } = await startConnectionsPreview({ port: Number(process.env.MCP_CONNECTIONS_PORT ?? 0) });
  console.log(url + "/connections/");
}
