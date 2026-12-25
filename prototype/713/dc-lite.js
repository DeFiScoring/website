// dc-lite: a small runtime for the #713 design boards served as prototype pages.
//
// The boards in docs/design/issue-713/ are written in the Design canvas format
// (<x-dc> markup with {{ holes }}, <sc-if>, <sc-for>, <dc-import>, and a
// `class Component extends DCLogic` with renderVals()). scripts/build-prototype-713.mjs
// turns each board into a page here: the markup as a JSON tree, the Component
// class as an inline script. This file renders that tree and re-renders it on
// setState, patching the DOM in place so focus and typed text survive.
//
// It implements only what the boards use: dotted-path holes (no expressions),
// whole-value attribute bindings, onClick / onChange / onInput, <sc-if value>,
// <sc-for list as> with $index, <dc-import name> child components with props,
// this.props / state / setState / forceUpdate and componentDidMount. All data is
// the boards' own simulated fixture; nothing here calls the network.
(function () {
  "use strict";
  var SVG = "http://www.w3.org/2000/svg";
  var BOOL = { disabled: 1, checked: 1, selected: 1, hidden: 1, readonly: 1, required: 1, open: 1, multiple: 1, autofocus: 1 };
  var HOLE = /\{\{\s*([^}]+?)\s*\}\}/g;
  var WHOLE = /^\s*\{\{\s*([^}]+?)\s*\}\}\s*$/;
  var defs = {};

  function DCLogic(props) {
    this.props = props || {};
    this.state = {};
  }
  DCLogic.prototype.setState = function (patch, cb) {
    var next = typeof patch === "function" ? patch(this.state, this.props) : patch;
    if (next) for (var k in next) if (Object.prototype.hasOwnProperty.call(next, k)) this.state[k] = next[k];
    schedule(this, cb);
  };
  DCLogic.prototype.forceUpdate = function (cb) { schedule(this, cb); };
  DCLogic.prototype.renderVals = function () { return {}; };

  var pending = null;
  var callbacks = [];
  function schedule(inst, cb) {
    if (cb) callbacks.push(cb.bind(inst));
    if (pending) return;
    pending = Promise.resolve().then(function () {
      pending = null;
      renderAll();
      keepQuery();
      var cbs = callbacks; callbacks = [];
      cbs.forEach(function (f) { try { f(); } catch (e) { console.error(e); } });
    });
  }

  function lookup(path, scope) {
    if (path === "true") return true;
    if (path === "false") return false;
    if (path === "null") return null;
    if (/^-?\d+(\.\d+)?$/.test(path)) return Number(path);
    var q = /^(['"])(.*)\1$/.exec(path);
    if (q) return q[2];
    var parts = path.split(".");
    var v = scope;
    for (var i = 0; i < parts.length; i++) {
      if (v == null) return undefined;
      v = v[parts[i]];
    }
    return v;
  }
  function text(s, scope) {
    return s.indexOf("{{") < 0 ? s : s.replace(HOLE, function (_, p) {
      var v = lookup(p, scope);
      return v == null || typeof v === "boolean" ? "" : String(v);
    });
  }
  function raw(s, scope) {
    var m = WHOLE.exec(s);
    return m ? lookup(m[1], scope) : text(s, scope);
  }
  // Links computed in renderVals() still name boards (X.dc.html) or canvas
  // artboards; point them at the generated pages, as the build does for literal links.
  var canvases = {}, thisPass = "";
  function fixHref(h) {
    var m = /^([A-Za-z0-9_]+)\.dc\.html(\?[^#]*)?(#.*)?$/.exec(h);
    if (m) return m[1] + ".html" + (m[2] || "") + (m[3] || "");
    m = /^https:\/\/claude\.ai\/artifact\/([A-Za-z0-9]+)(?:#artboard-([A-Za-z0-9_-]+))?$/.exec(h);
    if (m && canvases[m[1]]) {
      var file = (m[2] || "Main") + ".html";
      return canvases[m[1]] === thisPass ? file : "../" + canvases[m[1]] + "/" + file;
    }
    return h;
  }
  function camel(s) { return s.replace(/-([a-z])/g, function (_, c) { return c.toUpperCase(); }); }

  // A rendered node is a plain description: {t: text} or {tag, ns, attrs, on, kids}.
  function build(node, scope, ctx, out, ns) {
    if (typeof node === "string") { out.push({ t: text(node, scope) }); return; }
    var tag = node[0], attrs = node[1] || {}, kids = node[2] || [];
    if (tag === "sc-if") {
      if (raw(attrs.value || "", scope)) kids.forEach(function (k) { build(k, scope, ctx, out, ns); });
      return;
    }
    if (tag === "sc-for") {
      var list = raw(attrs.list || "", scope);
      var as = attrs.as || "item";
      if (Array.isArray(list)) list.forEach(function (item, i) {
        var s = Object.create(scope);
        s[as] = item; s.$index = i;
        kids.forEach(function (k) { build(k, s, ctx, out, ns); });
      });
      return;
    }
    if (tag === "dc-import") {
      var props = {};
      for (var a in attrs) if (a !== "name" && a.indexOf("hint-") !== 0) props[camel(a)] = raw(attrs[a], scope);
      var key = ctx.path + "/" + attrs.name + "#" + (ctx.n++);
      var child = instance(attrs.name, key, props);
      if (child) child.tree.forEach(function (k) { build(k, child.vals, { path: key, n: 0 }, out, ns); });
      return;
    }
    var cns = tag === "svg" ? SVG : (ns === SVG && tag !== "foreignObject" ? SVG : null);
    var el = { tag: tag, ns: cns, attrs: {}, on: {}, kids: [] };
    for (var name in attrs) {
      var v = attrs[name];
      if (/^on[A-Z]/.test(name)) { var f = raw(v, scope); if (typeof f === "function") el.on[name.slice(2).toLowerCase()] = f; continue; }
      if (name.indexOf("hint-") === 0) continue;
      var r = raw(v, scope);
      var an = name === "className" ? "class" : name === "htmlFor" ? "for" : name;
      if (r === true) el.attrs[an] = BOOL[an.toLowerCase()] ? "" : "true";
      else if (r === false) { if (an.indexOf("aria-") === 0) el.attrs[an] = "false"; }
      else if (r != null && typeof r !== "function") el.attrs[an] = an === "href" ? fixHref(String(r)) : String(r);
    }
    kids.forEach(function (k) { build(k, scope, ctx, el.kids, cns); });
    out.push(el);
  }

  var instances = {};
  function instance(name, key, props) {
    var def = defs[name];
    if (!def) { console.error("dc-lite: no component " + name); return null; }
    var inst = instances[key];
    var merged = Object.assign({}, def.defaults, props);
    if (!inst) {
      inst = instances[key] = new def.Component(merged);
      if (!inst.state) inst.state = {};
      inst.__mounted = false;
    } else inst.props = merged;
    var vals;
    try { vals = inst.renderVals() || {}; } catch (e) { console.error(e); vals = {}; }
    if (!inst.__mounted) { inst.__mounted = true; if (inst.componentDidMount) mounts.push(inst); }
    return { tree: def.tree, vals: vals };
  }
  var mounts = [];

  function create(d) {
    if ("t" in d) return document.createTextNode(d.t);
    var el = d.ns ? document.createElementNS(d.ns, d.tag) : document.createElement(d.tag);
    for (var a in d.attrs) el.setAttribute(a, d.attrs[a]);
    el.__on = d.on;
    d.kids.forEach(function (k) { el.appendChild(create(k)); });
    props(el, d);
    return el;
  }
  function props(el, d) {
    var tag = d.tag;
    if (tag === "input" || tag === "textarea" || tag === "select") {
      if ("value" in d.attrs && el.value !== d.attrs.value) el.value = d.attrs.value;
      if (tag === "input") el.checked = "checked" in d.attrs;
    }
    if (tag === "option") el.selected = "selected" in d.attrs;
  }
  function patch(parent, dom, d) {
    if (!dom) { parent.appendChild(create(d)); return; }
    if ("t" in d) {
      if (dom.nodeType === 3) { if (dom.data !== d.t) dom.data = d.t; }
      else parent.replaceChild(create(d), dom);
      return;
    }
    if (dom.nodeType !== 1 || dom.localName !== d.tag || (dom.namespaceURI === SVG) !== (d.ns === SVG)) {
      parent.replaceChild(create(d), dom);
      return;
    }
    var keepOpen = d.tag === "details" || d.tag === "dialog";
    for (var i = dom.attributes.length - 1; i >= 0; i--) {
      var n = dom.attributes[i].name;
      if (!(n in d.attrs) && !(keepOpen && n === "open")) dom.removeAttribute(n);
    }
    for (var a in d.attrs) if (dom.getAttribute(a) !== d.attrs[a]) dom.setAttribute(a, d.attrs[a]);
    dom.__on = d.on;
    var kids = dom.childNodes;
    for (var k = 0; k < d.kids.length; k++) patch(dom, kids[k], d.kids[k]);
    while (kids.length > d.kids.length) dom.removeChild(dom.lastChild);
    props(dom, d);
  }

  var root = null, rootName = null, rootProps = {};
  function renderAll() {
    var out = [];
    mounts = [];
    var top = instance(rootName, "root", rootProps);
    if (!top) return;
    top.tree.forEach(function (k) { build(k, top.vals, { path: "root", n: 0 }, out, null); });
    for (var i = 0; i < out.length; i++) patch(root, root.childNodes[i], out[i]);
    while (root.childNodes.length > out.length) root.removeChild(root.lastChild);
    var m = mounts; mounts = [];
    m.forEach(function (inst) { try { inst.componentDidMount(); } catch (e) { console.error(e); } });
    scrollStops();
  }

  // A scroll area is a tab stop only while it has something to scroll, in either direction,
  // and it has a name, because a screen reader announces it when it takes focus.
  function scrollStops() {
    document.querySelectorAll('.p713-wide, #dc-root [role=region], #dc-root [style*="overflow"]').forEach(function (el) {
      if (textLike(el)) return;
      var cs = getComputedStyle(el), x = /auto|scroll/.test(cs.overflowX), y = /auto|scroll/.test(cs.overflowY);
      if (!x && !y) return; // not a scroll area: leave its tabindex alone
      if ((x && el.scrollWidth > el.clientWidth + 1) || (y && el.scrollHeight > el.clientHeight + 1)) { el.setAttribute("tabindex", "0"); nameArea(el); } else el.removeAttribute("tabindex");
    });
  }

  // A board's own name wins. Otherwise one table lends its caption, or the heading above it;
  // anything longer is the body of the screen and takes the page title.
  function nameArea(el) {
    if (el.localName === "main") return;
    if (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby")) { if (!el.hasAttribute("role") && /^(div|pre)$/.test(el.localName)) el.setAttribute("role", "group"); return; }
    var tables = el.querySelectorAll("table"), text = function (n) { return n ? n.textContent.replace(/\s+/g, " ").trim() : ""; }, name = "";
    var one = tables.length === 1 && !el.querySelector("h1,h2,h3"), body = el.querySelectorAll("h1,h2,h3").length > 1;
    if (one) name = text(tables[0].caption);
    if (!name && !body) {
      name = text(el.querySelector("h1,h2,h3"));
      for (var p = el; !name && p && p.id !== "dc-root"; p = p.parentElement)
        for (var b = p.previousElementSibling; !name && b; b = b.previousElementSibling) {
          var hs = b.matches("h1,h2,h3,h4") ? [b] : b.querySelectorAll("h1,h2,h3,h4");
          name = text(hs[hs.length - 1]);
        }
    }
    if (!name) name = (text(document.querySelector("#dc-root h1")) || document.title) + ", content";
    if (!el.hasAttribute("role")) el.setAttribute("role", one ? "region" : "group");
    el.setAttribute("aria-label", name);
  }

  // A board with pageQuery() names its own state; keep it in the address so that
  // browser Back returns to the same tab and state instead of the first one.
  function keepQuery() {
    var top = instances.root;
    if (!top || typeof top.pageQuery !== "function") return;
    try {
      var q = "?" + top.pageQuery();
      if (q !== location.search) history.replaceState(history.state, "", q + location.hash);
    } catch (e) { /* no address to write to (sandboxed frame) */ }
  }

  function textLike(el) {
    if (el.localName === "textarea") return true;
    if (el.localName !== "input") return false;
    var t = (el.getAttribute("type") || "text").toLowerCase();
    return t !== "checkbox" && t !== "radio" && t !== "file";
  }
  function dispatch(e) {
    var type = e.type;
    for (var el = e.target; el && el !== root.parentNode; el = el.parentNode) {
      var on = el.__on;
      if (!on) continue;
      var fn = null;
      if (type === "click") fn = on.click;
      else if (type === "input") fn = on.input || (textLike(el) ? on.change : null);
      else if (type === "change") fn = textLike(el) ? null : on.change;
      if (fn) {
        if (type === "click" && el.localName === "a" && el.getAttribute("href") === "#") e.preventDefault();
        try { fn.call(null, e); } catch (err) { console.error(err); }
        return;
      }
    }
  }

  window.DCLogic = DCLogic;
  window.DC = {
    define: function (name, Component, tree, defaults) {
      defs[name] = { Component: Component, tree: tree, defaults: defaults || {} };
    },
    links: function (map, pass) { canvases = map; thisPass = pass; },
    mount: function (name, el) {
      root = el; rootName = name;
      // ?scenario=stale (or any declared prop) picks a starting state.
      var q = new URLSearchParams(location.search);
      q.forEach(function (v, k) { if (k in (defs[name] || {}).defaults) rootProps[k] = v; });
      ["click", "input", "change"].forEach(function (t) { root.addEventListener(t, dispatch); });
      renderAll();
      window.addEventListener("resize", scrollStops);
      window.addEventListener("load", scrollStops);
      root.addEventListener("toggle", scrollStops, true);
    },
  };
})();
