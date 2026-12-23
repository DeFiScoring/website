// SQLite migration reading for INT-033 (#1101): statements, what each one
// does, and the schema a list of migrations leaves.
//
// Statements are split by a tokenizer (strings, quoted names, comments,
// trigger bodies). The replay runs them in an in-memory database inside a
// child process with a time limit and an empty environment. SQL that could
// reach outside that database is refused before anything runs.

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Tokens: { t: word|name|str|num|punct, v, s, e }. Comments are dropped. */
export function tokens(sql) {
  const out = [];
  const re = /\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*(?:'|$)|"(?:[^"]|"")*(?:"|$)|`(?:[^`]|``)*(?:`|$)|\[[^\]]*(?:\]|$)|[\p{L}_][\p{L}\p{N}_$]*|[0-9][0-9a-zA-Z_.]*|[\s\S]/uy;
  for (let m; re.lastIndex < sql.length && (m = re.exec(sql));) {
    const v = m[0], s = m.index, e = s + v.length, c = v[0];
    if (/\s/.test(c) || v.startsWith("--") || v.startsWith("/*")) continue;
    if (c === "'") out.push({ t: "str", v: v.slice(1, -1).replaceAll("''", "'"), s, e });
    else if (c === '"' || c === "`") out.push({ t: "name", v: v.slice(1, -1).replaceAll(c + c, c), s, e });
    else if (c === "[" && v.length > 1) out.push({ t: "name", v: v.slice(1, -1), s, e });
    else if (/[\p{L}_]/u.test(c)) out.push({ t: "word", v, s, e });
    else if (/[0-9]/.test(c)) out.push({ t: "num", v, s, e });
    else out.push({ t: "punct", v, s, e });
  }
  return out;
}

const kw = (t, w) => t?.t === "word" && t.v.toUpperCase() === w;

/** One list of tokens per statement. A trigger's BEGIN … END stays in its statement. */
export function statements(sql) {
  const list = [];
  let cur = [], depth = 0, trigger = false;
  for (const t of tokens(sql)) {
    if (t.t === "punct" && t.v === ";" && depth === 0) { if (cur.length) list.push(cur); cur = []; trigger = false; continue; }
    cur.push(t);
    if (kw(t, "TRIGGER") && cur.length <= 3 && kw(cur[0], "CREATE")) trigger = true;
    if (trigger && (kw(t, "BEGIN") || kw(t, "CASE"))) depth++;
    if (trigger && kw(t, "END") && depth > 0) depth--;
  }
  if (cur.length) list.push(cur);
  return list;
}

const SAFE_PRAGMA = new Set(["foreign_keys", "defer_foreign_keys"]);

/** What one statement does: { kind, table?, … }, names lower-cased. */
export function classify(st) {
  const up = st.map((t) => (t.t === "word" ? t.v.toUpperCase() : t.t === "punct" ? t.v : null));
  const name = (i) => {                                               // [schema.]name
    if (st[i + 1]?.v === "." && st[i + 1].t === "punct") i += 2;
    return st[i] && ["word", "name", "str"].includes(st[i].t) ? st[i].v.toLowerCase() : null;
  };
  const past = (i, ...words) => (words.every((w, k) => up[i + k] === w) ? i + words.length : i);
  const danger = up.findIndex((w, i) => w === "RECURSIVE" || (["LOAD_EXTENSION", "WRITEFILE", "READFILE", "EDIT"].includes(w) && up[i + 1] === "(") || (st[i].t === "name" && /^(?:load_extension|writefile|readfile|edit)$/i.test(st[i].v) && up[i + 1] === "("));
  const refused = danger >= 0 ? { refused: st[danger].v.toLowerCase() } : {};
  let i = 0;
  switch (up[0]) {
    case "ATTACH": case "DETACH": case "VACUUM": return { kind: up[0].toLowerCase(), refused: up[0].toLowerCase() };
    case "PRAGMA": { const p = name(1); return { kind: "pragma", pragma: p, ...(SAFE_PRAGMA.has(p) ? refused : { refused: `pragma ${p}` }) }; }
    case "BEGIN": case "COMMIT": case "END": case "ROLLBACK": case "SAVEPOINT": case "RELEASE": return { kind: "transaction", refused: up[0].toLowerCase() };
    case "CREATE": {
      i = 1;
      if (up[i] === "TEMP" || up[i] === "TEMPORARY") i++;
      const unique = up[i] === "UNIQUE"; if (unique) i++;
      const what = up[i];
      if (what === "VIRTUAL") return { kind: "create-virtual-table", table: name(past(3, "IF", "NOT", "EXISTS")), refused: "virtual table" };
      i = past(i + 1, "IF", "NOT", "EXISTS");
      if (what === "TABLE") return { kind: "create-table", table: name(i), ...refused };
      const on = up.indexOf("ON", i);
      if (what === "INDEX") return { kind: unique ? "create-unique-index" : "create-index", name: name(i), table: name(on + 1), ...refused };
      if (what === "TRIGGER") return { kind: "create-trigger", name: name(i), table: name(on + 1), ...refused };
      if (what === "VIEW") return { kind: "create-view", name: name(i), ...refused };
      break;
    }
    case "DROP": { const what = (up[1] ?? "").toLowerCase(), n = name(past(2, "IF", "EXISTS")); return { kind: `drop-${what}`, ...(what === "table" ? { table: n } : { name: n }), ...refused }; }
    case "ALTER": {
      const table = name(2);
      i = st[3]?.v === "." ? 5 : 3;
      if (up[i] === "RENAME" && up[i + 1] === "TO") return { kind: "rename-table", table, to: name(i + 2), ...refused };
      if (up[i] === "RENAME") { const c = past(i + 1, "COLUMN"); return { kind: "rename-column", table, column: st[c]?.v.toLowerCase() ?? null, to: st[c + 2]?.v.toLowerCase() ?? null, ...refused }; }
      if (up[i] === "DROP") return { kind: "drop-column", table, column: st[past(i + 1, "COLUMN")]?.v.toLowerCase() ?? null, ...refused };
      if (up[i] === "ADD") {
        const c = past(i + 1, "COLUMN"), rest = up.slice(c + 1);
        const nn = rest.some((w, k) => w === "NOT" && rest[k + 1] === "NULL");
        const d = rest.indexOf("DEFAULT");
        return { kind: "add-column", table, column: st[c]?.v.toLowerCase() ?? null, not_null: nn, has_default: d >= 0 && rest[d + 1] !== "NULL", ...refused };
      }
      break;
    }
    case "INSERT": case "REPLACE": return { kind: up[0] === "REPLACE" || up[2] === "REPLACE" || up.some((w, k) => w === "DO" && up[k + 1] === "UPDATE") ? "upsert" : "insert", table: name(up.indexOf("INTO") + 1), ...refused };
    case "UPDATE": return { kind: "update", table: name(up[1] === "OR" ? 3 : 1), ...refused };
    case "DELETE": return { kind: "delete", table: name(2), ...refused };
    case "WITH": {                                                    // the statement after the common tables
      let depth = 0;
      const k = up.findIndex((w, j) => { if (w === "(") depth++; else if (w === ")") depth--; return depth === 0 && (["DELETE", "UPDATE", "INSERT"].includes(w) || (w === "REPLACE" && up[j + 1] === "INTO")); });
      return { ...(k > 0 ? classify(st.slice(k)) : { kind: "with" }), ...refused };
    }
    case "SELECT": case "ANALYZE": case "REINDEX": return { kind: up[0].toLowerCase(), ...refused };
  }
  return { kind: "other", ...refused };
}

export const factsOf = (sql) => statements(sql).map(classify);

/** The schema left by applying files in order, or the failure. Runs in the child process. */
async function replayHere(files) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const q = (s) => `"${s.replaceAll('"', '""')}"`;
  const norm = (sql) => tokens(sql ?? "").map((t) => (t.t === "word" ? t.v.toLowerCase() : t.t === "str" ? `'${t.v}'` : t.v)).join(" ");
  for (const f of files) {
    try { db.exec(f.sql); } catch (e) { return { ok: false, file: f.path, error: String(e.message).slice(0, 200) }; }
  }
  const schema = { tables: {}, indexes: {}, triggers: {}, views: {} };
  for (const r of db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    const n = r.name.toLowerCase();
    if (r.type === "table") schema.tables[n] = {
      columns: Object.fromEntries(db.prepare(`PRAGMA table_info(${q(r.name)})`).all().map((c) => [c.name.toLowerCase(), { type: c.type.toUpperCase(), not_null: c.notnull === 1, default: c.dflt_value, pk: c.pk }])),
      foreign_keys: db.prepare(`PRAGMA foreign_key_list(${q(r.name)})`).all().map((f) => `${f.from}->${f.table}(${f.to}) delete ${f.on_delete} update ${f.on_update}`.toLowerCase()).sort(),
      unique: db.prepare(`PRAGMA index_list(${q(r.name)})`).all().filter((x) => x.unique === 1).map((x) => db.prepare(`PRAGMA index_info(${q(x.name)})`).all().map((c) => c.name ?? "<expression>").join(",").toLowerCase()).sort(),
      definition: norm(r.sql).replace(/^create table (?:if not exists )?\S+/, ""),
    };
    else schema[r.type === "index" ? "indexes" : r.type === "trigger" ? "triggers" : "views"][n] = { ...(r.type === "view" ? {} : { table: r.tbl_name.toLowerCase() }), definition: norm(r.sql).replace(/ if not exists/, "") };
  }
  db.close();
  return { ok: true, schema };
}

/**
 * Applies [{ path, sql }] in order to an empty in-memory database.
 * → { ok: true, schema } | { ok: false, refused|error, file }.
 */
export function replay(files, { timeoutMs = 20000 } = {}) {
  for (const f of files) for (const s of factsOf(f.sql)) if (s.refused) return { ok: false, file: f.path, refused: s.refused };
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", "--max-old-space-size=512", fileURLToPath(import.meta.url), "--replay-stdin"], { input: JSON.stringify(files), timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1 << 26, env: {}, stdio: ["pipe", "pipe", "ignore"] });
    return JSON.parse(out);
  } catch (e) { return { ok: false, file: null, error: e.code === "ETIMEDOUT" || e.signal === "SIGKILL" ? "timeout" : "replay process failed" }; }
}

if (process.argv[2] === "--replay-stdin" && process.argv[1] === fileURLToPath(import.meta.url)) {
  let input = "";
  for await (const c of process.stdin) input += c;
  process.stdout.write(JSON.stringify(await replayHere(JSON.parse(input))));
}
