// Static JavaScript module parser for structural intelligence (INT-032, #1100).
//
// tokenize() is a full lexer: strings, template literals with nested
// substitutions, comments, numbers, regular-expression literals (told apart
// from division by the previous token, the matching parenthesis and the kind
// of brace that closed), private names and a hashbang line. parseModule()
// reads module-level items from those tokens: declarations with exact spans,
// class members, import and export clauses with aliases, dynamic import(),
// require() and CommonJS exports.
//
// It is a parser of module structure, not of expressions: it never evaluates,
// imports or runs what it reads. Text it cannot tokenize or balance is
// reported in `errors` and the file is marked partial; it never throws on
// input. Pure: the result depends on the text only.
//
// Positions: line and col are 1-based, col counts UTF-16 units, and `end` is
// the last character of the span (inclusive).

export const PARSER = Object.freeze({ name: "intel-js-structure", version: "2" });

const ID_START = /[\p{ID_Start}$_]/u;
const ID_PART = /[\p{ID_Continue}$\u200c\u200d]/u;
const REGEX_BEFORE_WORD = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "instanceof", "else", "do", "await", "yield", "extends", "default"]);
const PAREN_STATEMENT = new Set(["if", "while", "for", "with"]);
const PUNCT = [">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**"];
const OPEN = { "(": ")", "[": "]", "{": "}" };

function cook(raw) {
  return raw.replace(/\\(u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|\r\n|[\s\S])/g, (m, all, a, b, c) => {
    const hex = a ?? b ?? c;
    if (hex !== undefined) { const n = parseInt(hex, 16); return n <= 0x10ffff ? String.fromCodePoint(n) : m; }
    if (/^[\r\n\u2028\u2029]/.test(all)) return "";
    return { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" }[all] ?? all;
  });
}

/**
 * Tokens: { t, v, s, e, nl } with t one of id, private, num, str, tmpl,
 * regex, punct; s/e are offsets (e exclusive); nl is true after a line break.
 * A template with no substitution is one `tmpl` token with simple: true;
 * otherwise its pieces are `tmpl` tokens around the substitution's tokens,
 * which sit between "${" and "}" punctuation.
 */
export function tokenize(src) {
  const out = [], errors = [], stack = [];
  let i = 0, nl = false;
  const push = (t, v, s, e, extra) => { out.push({ t, v, s, e, nl, ...extra }); nl = false; };
  if (src.charCodeAt(0) === 0xfeff) i = 1;
  if (src.startsWith("#!", i)) { while (i < src.length && src[i] !== "\n") i++; }

  const regexAllowed = () => {
    const p = out[out.length - 1];
    if (!p) return true;
    if (p.t === "id") return REGEX_BEFORE_WORD.has(p.v) && !(out[out.length - 2]?.v === "." || out[out.length - 2]?.v === "?.");
    if (p.t === "punct") {
      if (p.v === ")") return !!p.stmtParen;
      if (p.v === "]") return false;
      if (p.v === "}") return !!p.block;
      return p.v !== "++" && p.v !== "--";
    }
    return p.t === "tmpl" && p.open === true;
  };
  const isBlockBrace = () => {
    const p = out[out.length - 1];
    if (!p) return true;
    if (p.t === "punct") return p.v === ")" || p.v === ";" || p.v === "{" || p.v === "}" || p.v === "=>";
    if (p.t === "id") return !(REGEX_BEFORE_WORD.has(p.v) && !["else", "do"].includes(p.v));
    return false;
  };
  // Reads template text from i (after "`" or "}"). Returns when it reaches "`" or "${".
  const template = (start) => {
    let j = i;
    while (j < src.length) {
      if (src[j] === "\\") { j += 2; continue; }
      if (src[j] === "`") { push("tmpl", cook(src.slice(i, j)), start, j + 1, { simple: src[start] === "`", close: true }); i = j + 1; return; }
      if (src[j] === "$" && src[j + 1] === "{") {
        push("tmpl", cook(src.slice(i, j)), start, j, { open: true });
        push("punct", "${", j, j + 2);
        stack.push({ v: "${", at: out.length - 1 });
        i = j + 2; return;
      }
      j++;
    }
    errors.push({ code: "unterminated-template", offset: start });
    push("tmpl", "", start, src.length, { close: true });
    i = src.length;
  };

  while (i < src.length) {
    const c = src[i];
    if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") { nl = true; i++; continue; }
    if (c === " " || c === "\t" || (c > "\x7f" && /\s/.test(c)) || c === "\f" || c === "\v" || c === "\ufeff") { i++; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i++; continue; }
    if (c === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      if (e < 0) { errors.push({ code: "unterminated-comment", offset: i }); i = src.length; continue; }
      if (/[\n\r]/.test(src.slice(i, e))) nl = true;
      i = e + 2; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n" && src[j] !== "\r") j += src[j] === "\\" ? (src[j + 1] === "\r" && src[j + 2] === "\n" ? 3 : 2) : 1;
      if (src[j] !== c) { errors.push({ code: "unterminated-string", offset: i }); push("str", cook(src.slice(i + 1, j)), i, Math.min(j, src.length), { bad: true }); i = j; continue; }
      push("str", cook(src.slice(i + 1, j)), i, j + 1); i = j + 1; continue;
    }
    if (c === "`") { const s = i; i++; template(s); continue; }
    const cp = String.fromCodePoint(src.codePointAt(i));
    if (ID_START.test(cp) || c === "\\" || (c === "#" && ID_START.test(src[i + 1] ?? ""))) {
      const s = i, priv = c === "#";
      if (priv) i++;
      while (i < src.length) {
        if (src[i] === "\\" && src[i + 1] === "u") { const m = /^\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4})/.exec(src.slice(i, i + 12)); if (!m) break; i += m[0].length; continue; }
        const q = String.fromCodePoint(src.codePointAt(i));
        if (!ID_PART.test(q)) break;
        i += q.length;
      }
      if (i === s) { errors.push({ code: "bad-character", offset: i }); i++; continue; }
      push(priv ? "private" : "id", cook(src.slice(s, i)), s, i); continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(?:0[xXbBoO][0-9a-fA-F_]+n?|(?:[0-9][0-9_]*)?(?:\.[0-9_]*)?(?:[eE][+-]?[0-9_]+)?n?)/.exec(src.slice(i, i + 400));
      const len = Math.max(1, m[0].length);
      push("num", src.slice(i, i + len), i, i + len); i += len; continue;
    }
    if (c === "/" && regexAllowed()) {
      let j = i + 1, cls = false, ok = false;
      for (; j < src.length && src[j] !== "\n" && src[j] !== "\r"; j++) {
        if (src[j] === "\\") { j++; continue; }
        if (src[j] === "[") cls = true; else if (src[j] === "]") cls = false;
        else if (src[j] === "/" && !cls) { ok = true; break; }
      }
      if (ok) {
        j++;
        while (j < src.length && /[a-zA-Z]/.test(src[j])) j++;
        push("regex", src.slice(i, j), i, j); i = j; continue;
      }
      errors.push({ code: "unterminated-regex", offset: i });
      push("punct", "/", i, i + 1); i++; continue;
    }
    if (c === "}" && stack.length && stack[stack.length - 1].v === "${") {
      const o = stack.pop();
      push("punct", "}", i, i + 1, { match: o.at, template: true });
      out[o.at].match = out.length - 1;
      const s = i; i++;
      template(s);
      continue;
    }
    if (OPEN[c]) {
      const prev = out[out.length - 1];
      const extra = c === "(" ? { stmtParen: prev?.t === "id" && (PAREN_STATEMENT.has(prev.v) || (prev.v === "await" && out[out.length - 2]?.v === "for")) && out[out.length - 2]?.v !== "." } : c === "{" ? { block: isBlockBrace() } : {};
      push("punct", c, i, i + 1, extra);
      stack.push({ v: c, at: out.length - 1 });
      i++; continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      const o = stack[stack.length - 1];
      if (o && OPEN[o.v] === c) {
        stack.pop();
        push("punct", c, i, i + 1, { match: o.at, stmtParen: out[o.at].stmtParen, block: out[o.at].block });
        out[o.at].match = out.length - 1;
      } else { errors.push({ code: "unbalanced", offset: i }); push("punct", c, i, i + 1); }
      i++; continue;
    }
    const p = PUNCT.find((x) => src.startsWith(x, i));
    // "?." followed by a digit is a conditional, not optional chaining.
    const v = p === "?." && /[0-9]/.test(src[i + 2] ?? "") ? "?" : p ?? c;
    if (!p && !/[;,<>+\-*/%&|^!~?:=.@]/.test(c)) errors.push({ code: "bad-character", offset: i });
    push("punct", v, i, i + v.length); i += v.length;
  }
  for (const o of stack) errors.push({ code: "unbalanced", offset: out[o.at].s });
  return { tokens: out, errors };
}

/** Maps offsets to 1-based { line, col }. */
export function positions(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  return (off) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= off) lo = m; else hi = m - 1; }
    return { line: lo + 1, col: off - starts[lo] + 1 };
  };
}

// A token that, at the start of a line, continues the previous expression.
const CONTINUES = new Set([".", "?.", ",", "(", "[", "+", "-", "*", "/", "%", "**", "=", "==", "===", "!=", "!==", "<", ">", "<=", ">=", "&&", "||", "??", "&", "|", "^", "<<", ">>", ">>>", "?", ":", "=>", "+=", "-=", "*=", "/="]);
const WANTS_MORE = new Set(["typeof", "in", "of", "delete", "void", "new", "instanceof", "await", "return", "extends", "case"]);

export function parseModule(src) {
  const { tokens: T, errors: lexErrors } = tokenize(src);
  const at = positions(src);
  const span = (a, b) => ({ start: at(T[a].s), end: at(Math.max(T[b].s, T[b].e - 1)) });
  const symbols = [], imports = [], exports = [];
  const is = (i, v) => T[i] !== undefined && T[i].t !== "str" && T[i].t !== "tmpl" && T[i].t !== "regex" && T[i].v === v;
  const isId = (i) => T[i]?.t === "id";
  const nameAt = (i) => (T[i] && (T[i].t === "id" || T[i].t === "str") ? T[i].v : null);
  const skip = (i) => (T[i]?.match > i ? T[i].match : i); // past a bracketed group

  // Index of the last token of the expression statement or initializer that starts at i.
  const endOfStatement = (i) => {
    let j = i, last = i;
    while (j < T.length) {
      if (is(j, ";")) return j;
      if (j > i && T[j].nl) {
        const prev = T[last];
        const more = (prev.t === "punct" && !["}", ")", "]", "++", "--"].includes(prev.v)) || (prev.t === "id" && WANTS_MORE.has(prev.v) && !(last > i && (is(last - 1, ".") || is(last - 1, "?.")))) || (prev.t === "tmpl" && prev.open);
        const goesOn = (T[j].t === "punct" && CONTINUES.has(T[j].v)) || T[j].t === "tmpl" || (T[j].t === "id" && (T[j].v === "in" || T[j].v === "instanceof"));
        if (!more && !goesOn) return last;
      }
      if (is(j, "}") && !(T[j].match >= i)) return last; // the enclosing block ends
      const k = skip(j);
      last = k; j = k + 1;
    }
    return Math.min(Math.max(i, last), T.length - 1);
  };

  // Names bound by a pattern starting at i: identifier, {…} or […]. Returns the index after it.
  const pattern = (i, names) => {
    if (isId(i)) { names.push({ name: T[i].v, i }); return i + 1; }
    if (is(i, "{") || is(i, "[")) {
      const obj = T[i].v === "{", end = skip(i);
      let j = i + 1;
      while (j < end) {
        if (is(j, ",")) { j++; continue; }
        if (is(j, "...")) j++;
        if (obj && !is(j - 1, "...")) {
          const key = j;
          j = is(j, "[") ? skip(j) + 1 : j + 1;                    // the property name
          if (is(j, ":")) j = pattern(j + 1, names); else if (isId(key)) names.push({ name: T[key].v, i: key });
        } else j = pattern(j, names);
        if (is(j, "=")) { while (j < end && !is(j, ",")) j = skip(j) + 1; } // default value
        else if (j < end && !is(j, ",")) j = skip(j) + 1;
      }
      return end + 1;
    }
    return i + 1;
  };

  const members = (bodyOpen, cls) => {
    const end = skip(bodyOpen), list = [];
    let i = bodyOpen + 1;
    while (i < end) {
      if (is(i, ";")) { i++; continue; }
      const s = i;
      let isStatic = false, accessor = null;
      const plainName = (k) => is(k, "(") || is(k, "=") || is(k, ";") || k === end;
      if (is(i, "static") && !plainName(i + 1)) { isStatic = true; i++; }
      if (is(i, "{")) { i = skip(i) + 1; continue; }                 // static block
      if (is(i, "async") && !plainName(i + 1) && !T[i + 1].nl) i++;
      if (is(i, "*")) i++;
      if ((is(i, "get") || is(i, "set")) && !plainName(i + 1)) { accessor = T[i].v; i++; }
      const n = T[i], computed = is(i, "[");
      i = computed ? skip(i) + 1 : i + 1;
      if (is(i, "(")) {
        i = skip(i) + 1;
        const e = is(i, "{") ? skip(i) : i - 1;
        if (!computed && n && n.t !== "punct") list.push({ name: n.v, kind: accessor ?? "method", static: isStatic, of: cls, ...span(s, Math.min(e, end)) });
        i = e + 1;
      } else i = Math.max(i, endOfStatement(i - 1) + 1);              // a field
    }
    return list;
  };

  // A declaration at i. Returns { names, last } or null.
  const declaration = (i, exported) => {
    const s = exported ?? i;
    let j = i;
    if (is(j, "async") && is(j + 1, "function") && !T[j + 1].nl) j++;
    if (is(j, "function")) {
      j++;
      if (is(j, "*")) j++;
      const name = isId(j) ? T[j++].v : null;
      if (!is(j, "(")) return null;
      j = skip(j) + 1;
      const last = is(j, "{") ? skip(j) : j - 1;
      if (name) symbols.push({ name, kind: "function", exported: false, ...span(s, last) });
      return { names: name ? [name] : [], last };
    }
    if (is(j, "class")) {
      j++;
      const name = isId(j) && T[j].v !== "extends" ? T[j++].v : null;
      while (j < T.length && !is(j, "{")) j = skip(j) + 1;
      const last = j < T.length ? skip(j) : T.length - 1;
      if (name) symbols.push({ name, kind: "class", exported: false, ...span(s, last), members: is(j, "{") ? members(j, name) : [] });
      return { names: name ? [name] : [], last };
    }
    if ((is(j, "const") || is(j, "let") || is(j, "var")) && (isId(j + 1) || is(j + 1, "{") || is(j + 1, "["))) {
      const kind = T[j].v, names = [];
      const last = endOfStatement(j);
      let k = j + 1;
      while (k <= last) {
        const own = [], from = k;                                    // a pattern starts at its bracket, not its first name
        k = pattern(k, own);
        let e = k - 1;
        while (k <= last && !is(k, ",") && !is(k, ";")) { e = skip(k); k = e + 1; }
        for (const n of own) names.push({ ...n, from, to: Math.min(e, last) });
        k++;
      }
      // One declarator spans the statement; several each span their own.
      const single = new Set(names.map((n) => n.from)).size <= 1;
      for (const n of names) symbols.push({ name: n.name, kind, exported: false, ...(single ? span(s, last) : span(n.from, n.to)) });
      return { names: names.map((n) => n.name), last };
    }
    return null;
  };

  // Last token of a declaration whose module specifier ends just before j: import attributes, then ";".
  const endOfFrom = (j) => {
    if ((is(j, "with") || (is(j, "assert") && !T[j].nl)) && is(j + 1, "{")) j = skip(j + 1) + 1;
    return is(j, ";") ? j : j - 1;
  };
  const clauseList = (open) => {                                      // { a, b as c, "x" as y }
    const end = skip(open), list = [];
    let j = open + 1;
    while (j < end) {
      if (is(j, ",")) { j++; continue; }
      const from = nameAt(j);
      let to = from;
      j++;
      if (is(j, "as")) { to = nameAt(j + 1); j += 2; }
      if (from !== null && to !== null) list.push([from, to]);
      while (j < end && !is(j, ",")) j++;
    }
    return list;
  };
  const addImport = (kind, spec, s, e, bindings, extra) => imports.push({ specifier: spec, kind, bindings, ...span(s, e), ...extra });

  const importDeclaration = (i) => {
    let j = i + 1;
    if (T[j]?.t === "str") { const e = endOfFrom(j + 1); addImport("static", T[j].v, i, e, [], { side_effect: true }); return e; }
    const bindings = [];
    if (isId(j) && !(is(j, "from") && T[j + 1]?.t === "str")) { bindings.push({ imported: "default", local: T[j].v }); j++; if (is(j, ",")) j++; }
    if (is(j, "*") && is(j + 1, "as")) { bindings.push({ imported: "*", local: nameAt(j + 2) }); j += 3; }
    else if (is(j, "{")) { for (const [a, b] of clauseList(j)) bindings.push({ imported: a, local: b }); j = skip(j) + 1; }
    if (!is(j, "from") || T[j + 1]?.t !== "str") return null;
    const e = endOfFrom(j + 2);
    addImport("static", T[j + 1].v, i, e, bindings);
    return e;
  };

  const exportDeclaration = (i) => {
    let j = i + 1;
    if (is(j, "*")) {
      j++;
      let ns = null;
      if (is(j, "as")) { ns = nameAt(j + 1); j += 2; }
      if (!is(j, "from") || T[j + 1]?.t !== "str") return null;
      const e = endOfFrom(j + 2), k = imports.length;
      addImport("reexport", T[j + 1].v, i, e, []);
      exports.push(ns === null ? { name: "*", from: k, imported: "*" } : { name: ns, from: k, imported: "*", namespace: true });
      return e;
    }
    if (is(j, "{")) {
      const list = clauseList(j);
      j = skip(j) + 1;
      if (is(j, "from") && T[j + 1]?.t === "str") {
        const e = endOfFrom(j + 2), k = imports.length;
        addImport("reexport", T[j + 1].v, i, e, []);
        for (const [a, b] of list) exports.push({ name: b, from: k, imported: a });
        return e;
      }
      for (const [a, b] of list) exports.push({ name: b, local: a });
      return is(j, ";") ? j : j - 1;
    }
    if (is(j, "default")) {
      const d = declaration(j + 1, i);
      if (d) {
        if (d.names[0]) exports.push({ name: "default", local: d.names[0] });
        else { symbols.push({ name: "default", kind: "default", exported: false, ...span(i, d.last) }); exports.push({ name: "default", local: "default" }); }
        return d.last;
      }
      const last = endOfStatement(j + 1);
      const only = isId(j + 1) && (last === j + 1 || (last === j + 2 && is(last, ";")));
      if (only) exports.push({ name: "default", local: T[j + 1].v });
      else { symbols.push({ name: "default", kind: "default", exported: false, ...span(i, last) }); exports.push({ name: "default", local: "default" }); }
      return last;
    }
    const d = declaration(j, i);
    if (!d) return null;
    for (const n of d.names) exports.push({ name: n, local: n });
    return d.last;
  };

  // module.exports = …, module.exports.x = …, exports.x = …
  const commonjs = (i) => {
    let j;
    if (is(i, "module") && is(i + 1, ".") && is(i + 2, "exports")) j = i + 3;
    else if (is(i, "exports") && (is(i + 1, ".") || is(i + 1, "["))) j = i + 1;
    else return;
    if (is(j, ".") && isId(j + 1) && is(j + 2, "=")) { exports.push({ name: T[j + 1].v, local: isId(j + 3) && (is(j + 4, ";") || T[j + 4]?.nl || !T[j + 4]) ? T[j + 3].v : null, cjs: true }); return; }
    if (!is(j, "=")) return;
    exports.push({ name: "default", local: isId(j + 1) && (is(j + 2, ";") || T[j + 2]?.nl || !T[j + 2]) ? T[j + 1].v : null, cjs: true });
    if (is(j + 1, "{")) {
      const end = skip(j + 1);
      for (let k = j + 2; k < end;) {
        if (is(k, ",")) { k++; continue; }
        if (nameAt(k) !== null && (is(k + 1, ",") || k + 1 === end)) exports.push({ name: T[k].v, local: T[k].v, cjs: true });
        else if (nameAt(k) !== null && is(k + 1, ":")) exports.push({ name: T[k].v, local: isId(k + 2) && (is(k + 3, ",") || k + 3 === end) ? T[k + 2].v : null, cjs: true });
        else if (nameAt(k) !== null && is(k + 1, "(")) exports.push({ name: T[k].v, local: null, cjs: true });
        while (k < end && !is(k, ",")) k = skip(k) + 1;
      }
    }
  };

  let esm = false;
  for (let i = 0; i < T.length;) {
    let last = null;
    if (is(i, "import") && !is(i + 1, "(") && !is(i + 1, ".")) { last = importDeclaration(i); if (last !== null) esm = true; }
    else if (is(i, "export")) { last = exportDeclaration(i); if (last !== null) esm = true; }
    else last = declaration(i)?.last ?? null;
    if (last === null) {
      commonjs(i);
      // A control statement's block ends it; anything else runs to its own end.
      let j = i, e = null;
      if (is(i, "{")) e = skip(i);
      else if (isId(i) && ["if", "for", "while", "switch", "try", "else", "do", "catch", "finally", "with"].includes(T[i].v)) {
        j = i + 1;
        if (is(j, "await")) j++;
        if (is(j, "(")) j = skip(j) + 1;
        e = is(j, "{") ? skip(j) : j <= i + 1 ? i : j - 1;
      }
      last = e ?? endOfStatement(i);
    }
    i = Math.max(i, last) + 1;
    while (is(i, ";")) i++;
  }

  // import() and require() at any depth.
  for (let i = 0; i < T.length; i++) {
    const dyn = is(i, "import") && T[i].t === "id" && is(i + 1, "("), req = is(i, "require") && T[i].t === "id" && is(i + 1, "(");
    if ((!dyn && !req) || is(i - 1, ".") || is(i - 1, "?.") || is(i - 1, "function")) continue;
    const a = T[i + 2], close = skip(i + 1);
    if (close === i + 1 || is(close + 1, "{")) continue;             // unbalanced, or a method named require
    const literal = a && (a.t === "str" || (a.t === "tmpl" && a.simple)) && (i + 3 === close || is(i + 3, ","));
    addImport(dyn ? "dynamic" : "require", literal ? a.v : null, i, close, [], literal ? {} : { computed: true });
  }

  // A UMD wrapper assigns module.exports inside a function or a condition.
  if (!esm && !exports.length) for (let i = 0; i < T.length; i++) {
    if (is(i, "module") && T[i].t === "id" && !is(i - 1, ".") && is(i + 1, ".") && is(i + 2, "exports") && is(i + 3, "=")) { exports.push({ name: "default", local: null, cjs: true }); break; }
  }

  const exported = new Set(exports.filter((x) => x.local != null).map((x) => x.local));
  for (const s of symbols) if (exported.has(s.name)) s.exported = true;
  const order = (a, b) => a.start.line - b.start.line || a.start.col - b.start.col;
  // `from` in exports is an index into imports: keep it valid after sorting.
  const sorted = imports.map((x, k) => ({ x, k })).sort((a, b) => order(a.x, b.x));
  const moved = new Map(sorted.map(({ k }, n) => [k, n]));
  for (const x of exports) if (x.from !== undefined) x.from = moved.get(x.from);
  const cjs = exports.some((x) => x.cjs) || imports.some((x) => x.kind === "require");
  return {
    module: esm ? "esm" : cjs ? "cjs" : "script",
    symbols: symbols.sort(order), imports: sorted.map(({ x }) => x), exports,
    errors: lexErrors.map((e) => ({ code: e.code, ...at(e.offset) })),
  };
}
