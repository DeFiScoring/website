#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export async function startSandbox() {
  const source = (name) => new URL(`./developer-sandbox/${name}`, import.meta.url);
  const [html, css, app] = await Promise.all([
    readFile(source('index.html')),
    readFile(source('sandbox.css')),
    build({ entryPoints: [fileURLToPath(source('app.mjs'))], bundle: true, platform: 'browser', write: false }),
  ]);
  const routes = new Map([
    ['/', ['text/html; charset=utf-8', html]],
    ['/sandbox.css', ['text/css; charset=utf-8', css]],
    ['/sandbox.js', ['text/javascript; charset=utf-8', app.outputFiles[0].contents]],
  ]);
  const server = createServer((request, response) => {
    const route = request.method === 'GET' && routes.get(request.url);
    if (!route) {
      response.writeHead(404);
      response.end();
      return;
    }
    const [type, body] = route;
    response.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    });
    response.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await startSandbox();
  console.log(`Developer sandbox at ${url}`);
}
