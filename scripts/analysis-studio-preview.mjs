// Build only the unpublished, offline fixture. No site config or routes change.
import { build } from 'esbuild';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureEvidence } from '../docs/design/analysis-studio/fixture-claims.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = resolve(root, 'docs/design/analysis-studio');
export async function buildAnalysisStudio(outdir) {
  await mkdir(outdir, { recursive: true });
  await Promise.all([
    build({ entryPoints: [resolve(source, 'studio.js')], bundle: true, format: 'esm', outfile: resolve(outdir, 'studio.js'), logLevel: 'silent',
      define: { __STUDIO_EVIDENCE__: JSON.stringify(fixtureEvidence()) } }),
    copyFile(resolve(source, 'index.html'), resolve(outdir, 'index.html')),
    copyFile(resolve(root, 'assets/css/tokens.css'), resolve(outdir, 'tokens.css')),
    copyFile(resolve(root, 'assets/css/analysis-studio.css'), resolve(outdir, 'studio.css')),
  ]);
  const [html, tokens, css, module] = await Promise.all(['index.html', 'tokens.css', 'studio.css', 'studio.js']
    .map((file) => readFile(resolve(outdir, file), 'utf8')));
  await writeFile(resolve(outdir, 'standalone.html'), html
    .replace('<link rel="stylesheet" href="tokens.css">', () => `<style>${tokens}</style>`)
    .replace('<link rel="stylesheet" href="studio.css">', () => `<style>${css}</style>`)
    .replace('<script type="module" src="studio.js"></script>', () => `<script type="module">${module.replace(/<\/script/gi, '<\\/script')}</script>`));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Supply the output directory for the unpublished preview.');
  await buildAnalysisStudio(resolve(process.argv[2]));
}
