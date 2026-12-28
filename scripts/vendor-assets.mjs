// Third-party scripts this site serves itself (#1731).
//
//   node scripts/vendor-assets.mjs [site directory]
//
// 1. assets/vendor/manifest.json lists every library: version, licence, size and
//    checksum. A changed byte, a file nobody listed or a missing licence fails.
// 2. No page and no script of ours loads a script from another site, whether as a
//    tag in the page or as an element created later.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIR = "assets/vendor";

const walk = (dir, base = dir) => fs.existsSync(dir)
  ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name)).split(path.sep).join("/")]))
  : [];

/** Problems with the vendored files under `root`; [] when all is as listed. */
export function checkVendor(root = ROOT) {
  const problems = [];
  const at = path.join(root, DIR, "manifest.json");
  if (!fs.existsSync(at)) return [{ code: "manifest_missing", file: `${DIR}/manifest.json` }];
  const { files } = JSON.parse(fs.readFileSync(at, "utf8"));
  const listed = new Set([`${DIR}/manifest.json`]);
  for (const f of files) {
    const home = `${DIR}/${f.name}/${f.version}/`;
    listed.add(f.file); listed.add(f.licence_file);
    if (!f.file.startsWith(home) || !f.licence_file.startsWith(home)) problems.push({ code: "wrong_directory", file: f.file });
    const text = path.join(root, f.licence_file);
    if (!f.licence || !fs.existsSync(text) || !fs.statSync(text).size) problems.push({ code: "licence_missing", file: f.licence_file });
    if (!fs.existsSync(path.join(root, f.file))) { problems.push({ code: "file_missing", file: f.file }); continue; }
    const bytes = fs.readFileSync(path.join(root, f.file));
    if (bytes.length !== f.bytes || createHash("sha256").update(bytes).digest("hex") !== f.sha256) problems.push({ code: "checksum", file: f.file });
    if (`sha384-${createHash("sha384").update(bytes).digest("base64")}` !== f.integrity) problems.push({ code: "integrity", file: f.file });
  }
  for (const f of walk(path.join(root, DIR))) if (!listed.has(`${DIR}/${f}`)) problems.push({ code: "not_listed", file: `${DIR}/${f}` });
  return problems;
}

// Loaders whose address is computed. Each was read: it can only be a path of this site.
export const REVIEWED_LOADERS = {
  "assets/js/onboarding.js": "loads one file of this site next to itself",
  "assets/js/research-source.js": "loads the script paths its own page passes in",
  "assets/js/subject-search.js": "loads one file of this site next to itself",
  "assets/js/wallet-connect.js": "loads the wallet dialog from the path that its own tag in the layout names",
};

// Files of the old theme's slider. They hold two video-player loaders, and nothing
// uses them. The day a page or script names this directory, they are checked too.
const UNUSED = "assets/revolution/";

const OUTSIDE = /^\s*(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i; // has a scheme, or starts with //
const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LITERAL = /^\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1\s*(?:[;,)\n]|$)/;

/** Scripts from another site that `text` loads. `file` is its path in the site. */
export function outsideScripts(file, text, reviewed = REVIEWED_LOADERS) {
  const found = [];
  const add = (code, index, detail) => found.push({ code, file, line: lineOf(text, index), detail: String(detail).trim().slice(0, 120) });

  for (const m of text.matchAll(/<script\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi)) {
    const src = m[1] ?? m[2] ?? m[3];
    if (OUTSIDE.test(src)) add("outside_tag", m.index, src);
  }
  for (const m of text.matchAll(/\b(?:import\s*\(|importScripts\s*\(|import\s+(?:[\w*{}\s,$]+\s+from\s+)?|export\s+[\w*{}\s,$]+\s+from\s+)\s*(["'`])([^"'`]+)\1/g)) {
    if (OUTSIDE.test(m[2]) && !m[2].startsWith("node:")) add("outside_import", m.index, m[2]);
  }

  // Elements created later. Every address given to one must be a literal we can
  // read, or a constant holding one; anything else needs a reviewed entry.
  for (const m of text.matchAll(/(?:([\w$]+)\s*=\s*)?[\w$.]*\bcreateElement\s*\(\s*(["'`])script\2/gi)) {
    if (!m[1]) { add("unreadable_loader", m.index, m[0]); continue; }
    const name = escapeRegExp(m[1]);
    // Up to the next script element: a later one may reuse the name.
    const from = m.index + m[0].length;
    const next = text.slice(from).search(/createElement\s*\(\s*["'`]script\b/i);
    const body = next < 0 ? text.slice(from) : text.slice(from, from + next);
    const sets = [...body.matchAll(new RegExp(`(?<![\\w$.])${name}\\s*(?:\\.src\\s*=(?!=)|\\.setAttribute\\s*\\(\\s*["'\`]src["'\`]\\s*,)`, "g"))];
    if (!sets.length && !reviewed[file]) add("unreadable_loader", m.index, m[0]);
    for (const s of sets) {
      const value = body.slice(s.index + s[0].length);
      let lit = LITERAL.exec(value);
      if (!lit) {
        const id = /^\s*([\w$]+)\s*[;,)\n]/.exec(value);
        const decl = id && [...text.matchAll(new RegExp(`(?<![\\w$.])${escapeRegExp(id[1])}\\s*=(?!=)`, "g"))];
        // A name assigned twice could hold either value.
        if (decl && decl.length === 1) lit = LITERAL.exec(text.slice(decl[0].index + decl[0][0].length));
      }
      const url = lit && !(lit[1] === "`" && lit[2].includes("${")) ? lit[2] : null;
      if (url === null) { if (!reviewed[file]) add("unreadable_loader", from + s.index, value.split("\n")[0]); }
      else if (OUTSIDE.test(url)) add("outside_loader", from + s.index, url);
    }
  }
  return found;
}

// The design prototypes are frozen documents with scripts of their own (#713, #744).
const INLINE_ALLOWED = /^prototype\//;

/**
 * Code inside a page: a script without src, or a handler in a tag. A stricter
 * response policy refuses both. Data blocks (JSON) are not code. In a script
 * file, only a handler written into markup counts.
 */
export function inlineCode(file, text) {
  if (INLINE_ALLOWED.test(file)) return [];
  const found = [];
  const add = (code, index, detail) => found.push({ code, file, line: lineOf(text, index), detail: String(detail).trim().slice(0, 120) });
  const page = /\.html?$/i.test(file);
  if (page) for (const m of text.matchAll(/<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)) {
    if (!/\ssrc\s*=/i.test(m[1]) && !/\stype\s*=\s*["']?application\/(?:ld\+)?json\b/i.test(m[1])) add("inline_script", m.index, m[0]);
  }
  // Without the bodies of data blocks, which may quote markup.
  const markup = page ? text.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script)/gi, (all, open, body, close) => open + body.replace(/[^\n]/g, " ") + close) : text;
  for (const m of markup.matchAll(/<[a-z][\w-]*(?=\s)(?:\s+[\w:-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*?\s+(on[a-z]+)\s*=/gi)) add("inline_handler", m.index, m[1]);
  for (const m of markup.matchAll(/\b(?:href|src|action)\s*=\s*["']?\s*javascript:/gi)) add("inline_handler", m.index, m[0]);
  return found;
}

/** Every outside script in a built site, and every tag or loader whose integrity value is not the listed one. */
export function checkSite(site, root = ROOT) {
  const { files } = JSON.parse(fs.readFileSync(path.join(root, DIR, "manifest.json"), "utf8"));
  const problems = [];
  const used = new Set();
  const known = new Set(files.map((v) => `/${v.file}?v=${v.version}`));
  const sources = walk(site).filter((f) => !f.startsWith(`${DIR}/`) && /\.(?:html?|m?js)$/i.test(f))
    .map((f) => [f, fs.readFileSync(path.join(site, f), "utf8")]);
  const inUse = sources.some(([f, text]) => !f.startsWith(UNUSED) && text.includes(UNUSED));
  for (const [f, text] of sources) {
    if (f.startsWith(UNUSED) && !inUse) continue;
    problems.push(...outsideScripts(f, text), ...inlineCode(f, text));
    if (!text.includes(`/${DIR}/`)) continue;
    for (const m of text.matchAll(new RegExp(`/${DIR}/[^"'\`\\s)]+`, "g"))) {
      if (!known.has(m[0]) && /\.m?js/.test(m[0])) problems.push({ code: "unknown_vendor_file", file: f, line: lineOf(text, m.index), detail: m[0] });
    }
    for (const v of files) if (text.includes(`/${v.file}`)) {
      used.add(v.name);
      if (!text.includes(v.integrity)) problems.push({ code: "integrity_not_named", file: f, line: 0, detail: v.name });
    }
  }
  return { problems, used: [...used].sort() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const site = process.argv[2];
  const problems = [...checkVendor(), ...(site ? checkSite(path.resolve(site)).problems : [])];
  for (const p of problems) console.log(`${p.code}  ${p.file}${p.line ? ":" + p.line : ""}${p.detail ? "  " + p.detail : ""}`);
  console.log(problems.length ? `vendor-assets: ${problems.length} problem(s)` : "vendor-assets: every file is as listed");
  process.exitCode = problems.length ? 1 : 0;
}
