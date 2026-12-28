// The sandbox as static files (#798): one page for the local command and for
// /developers/sandbox/, which the site build writes only when developer_sandbox
// is on. The catalog comes from docs/api/v2/openapi.json and the client is the
// file developers copy, so neither can drift from the API.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const SCOPES = { getRating: 'ratings:read', getEvidence: 'evidence:read', postStress: 'stress:run' };

/** One entry per operation of the API document. An operation without a known scope stops the build. */
export function catalogHtml(api) {
  const parameter = (p) => p.$ref ? api.components.parameters[p.$ref.split('/').pop()] : p;
  return Object.entries(api.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => {
    const scope = SCOPES[op.operationId];
    if (!scope) throw new Error(`no scope is known for ${op.operationId}`);
    const body = op.requestBody?.content['application/json'].example;
    const inputs = [...(op.parameters ?? []).map(parameter).map((p) => p.name + (p.required ? '' : ' (optional)')), ...Object.keys(body ?? {})];
    return `<div class="op"><dt><code>${esc(method.toUpperCase())} ${esc(path)}</code></dt>
          <dd>${esc(op.summary)}. Scope <code>${esc(scope)}</code>. Inputs: ${esc(inputs.join(', '))}. Can answer ${esc(Object.keys(op.responses).join(', '))}.</dd></div>`;
  })).join('\n          ');
}

export const changesHtml = (changes) => changes.map((c) => `<li><time datetime="${esc(c.date)}">${esc(c.date)}</time> ${esc(c.text)}</li>`).join('\n          ');

/** [name, content type, contents] for index.html, sandbox.css and sandbox.js. */
export async function sandboxFiles() {
  const [html, css, client, api, changes, app] = await Promise.all([
    read('index.html'), read('sandbox.css'), read('../../docs/api/v2/client.mjs'),
    read('../../docs/api/v2/openapi.json').then(JSON.parse), read('changes.json').then(JSON.parse),
    build({ entryPoints: [fileURLToPath(new URL('app.mjs', import.meta.url))], bundle: true, platform: 'browser', write: false, legalComments: 'none' }),
  ]);
  const parts = { VERSION: esc(api.info.version), CATALOG: catalogHtml(api), CHANGES: changesHtml(changes), CLIENT: esc(client.trim()) };
  return [
    ['index.html', 'text/html; charset=utf-8', html.replace(/<!--([A-Z]+)-->/g, (marker, name) => parts[name] ?? marker)],
    ['sandbox.css', 'text/css; charset=utf-8', css],
    ['sandbox.js', 'text/javascript; charset=utf-8', app.outputFiles[0].text],
  ];
}
