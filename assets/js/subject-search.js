/* DeFi Scoring – subject-search.js (#536)
 *
 * The one "find a subject" field in both layouts
 * (_includes/subject-search.html, shown only while `research_entry` is on).
 * It looks a subject up through the public read API and lists what it finds:
 *
 *   a canonical id     ast_… or col_…  GET /api/v1/assets/{id}
 *                      ent_…           GET /api/v1/entities/{id}
 *   a contract         0x… (every EVM chain) or eip155:1/erc20:0x…   GET /api/v1/resolve
 *   a provider id      coingecko:aave                                GET /api/v1/resolve
 *   a ticker or name   GET /api/v1/resolve?ticker=, /api/v1/resolve?name= (exact; also
 *                      issuers and protocols) and /api/v1/assets?q= (part of a name)
 *
 * and puts the rating of each asset it found beside it, from GET /api/v1/ratings.
 *
 * Rules:
 *   - It never opens a result for the reader, even when there is only one.
 *   - Several holders of one ticker are all listed, and the message says so.
 *   - Every result shows its type and its identifier, and an asset its risk
 *     severity, band and date. Without a figure it says which: not scored, no
 *     rating published, or the ratings could not be read.
 *   - A failed read is "could not search", never "not found".
 *   - A bare address may be a wallet, so it is also offered as one.
 *   - The search is in the address as ?find=, so a reload and Back show it again.
 *
 * Nothing is requested until the first search: api-client.js (and the demo
 * directory, while the screens are on demo data) load then. Without this
 * script the form still submits to the asset index as ?q=.
 */
(function (root) {
  "use strict";
  var ID = /^(ast|col|ent|prt|dep)_[0-9a-z]+$/i, BODY = /^[a-z]{3}_[0-9a-hjkmnp-tv-z]{26}$/;
  var ADDRESS = /^0x[0-9a-f]{40}$/i;
  var CONTRACT = /^(eip155:\d{1,12})\/(erc20|erc721|erc1155):(0x[0-9a-f]{40})$/i;
  var PROVIDER = /^([a-z][a-z0-9_-]{1,31}):([A-Za-z0-9._-]{1,80})$/;
  var TICKER = /^[^\s]{1,16}$/;
  // A bare address is looked up once per token standard, on every chain at once.
  var STANDARDS = ["erc20", "erc721", "erc1155"];
  var CHAIN_NAME = { "eip155:1": "Ethereum", "eip155:42161": "Arbitrum One", "eip155:8453": "Base", "eip155:10": "OP Mainnet", "eip155:137": "Polygon", "eip155:56": "BNB Smart Chain" };
  var LIST = 10, MAX_CANDIDATES = 10, RATINGS = 500;
  var BAND = { low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk", high: "High risk", severe: "Severe risk" };
  var TYPE = { asset: "Asset", nft_collection: "NFT collection", entity: "Issuer or custodian", protocol: "Protocol", wallet: "Wallet reference" };
  var DAY = /^\d{4}-\d{2}-\d{2}$/;

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  // What the reader typed → what to ask for.
  function parse(text) {
    var t = String(text || "").trim(), m;
    if (!t) return { kind: "empty" };
    if (t.length > 120) return { kind: "invalid", message: "That is too long to be a name or an identifier." };
    if (ID.test(t)) {
      t = t.toLowerCase();
      if (!BODY.test(t)) return { kind: "invalid", message: "That looks like an identifier, but part of it is missing or mistyped." };
      var p = t.slice(0, 3);
      if (p === "prt" || p === "dep") return { kind: "unserved", message: p === "prt" ? "A protocol cannot be looked up by its identifier yet. Try its name." : "Deployment records cannot be looked up yet." };
      return { kind: p === "ent" ? "entity" : "id", id: t };
    }
    if (ADDRESS.test(t)) return { kind: "address", address: t.toLowerCase() };
    if (/^0x/i.test(t)) return { kind: "invalid", message: "An address is 0x followed by 40 characters (0–9 and a–f)." };
    if ((m = CONTRACT.exec(t))) return { kind: "contract", chain: m[1].toLowerCase(), standard: m[2].toLowerCase(), address: m[3].toLowerCase() };
    if ((m = PROVIDER.exec(t))) return { kind: "provider", provider: m[1], id: m[2] };
    return { kind: "text", text: t, ticker: TICKER.test(t) ? t.replace(/^\$/, "") : null };
  }

  function assetHref(id, asOf) {
    return /^ast_/.test(id) ? "/research/asset/?id=" + encodeURIComponent(id) + (DAY.test(asOf || "") ? "&as_of=" + asOf : "") : null;
  }
  function fromRecord(d, asOf) {
    var type = d.subject && TYPE[d.subject.subject_type] ? d.subject.subject_type : "asset";
    var it = { type: type, id: d.id, name: d.display_name || null, ticker: d.ticker || null, href: assetHref(d.id, asOf), retired: null };
    if (d.status === "tombstoned") {
      var t = d.tombstone || {};
      it.retired = { reason: t.reason || null, date: t.effective_at ? String(t.effective_at).slice(0, 10) : null, successor: t.successor || null };
    }
    return it;
  }

  // item.rating: the row of the ratings list; null when the list is whole and
  // has none for this asset; false when that is not known.
  async function rate(items, read) {
    var found = items.filter(function (it) { return !it.retired && (it.type === "asset" || it.type === "nft_collection"); });
    if (!found.length) return;
    var r = await read, by = {}, listed = r.ok && Array.isArray(r.data);
    if (listed) r.data.forEach(function (x) { if (x && x.subject) by[x.subject.subject_id] = x; });
    var whole = listed && !(r.links && r.links.next);
    found.forEach(function (it) { it.rating = by[it.id] || (whole ? null : false); });
  }
  // A figure never leaves the page without the condition recorded beside it.
  function condition(r) {
    var c = r && r.critical_condition;
    return c && c.codes && c.codes.length ? "Critical condition recorded: " + c.codes.map(function (x) { return String(x).replace(/_/g, " "); }).join(", ") + (c.state === "review_overdue" ? " (review overdue)" : "") : null;
  }
  function ratingHtml(r) {
    var parts = r === false ? ["The rating could not be read"] : !r ? ["No rating published"] : r.model_withdrawn ? ["Model version withdrawn, not in force", condition(r)]
      : [r.value == null ? "Not scored" : r.value + "/100 risk severity", r.value == null ? null : BAND[r.band], r.as_of ? "as of " + String(r.as_of).slice(0, 10) : null, condition(r)];
    return '<span class="ss-rating">' + parts.filter(Boolean).map(function (p) { return "<span>" + esc(p) + "</span>"; }).join(" · ") + "</span>";
  }

  // One search. Resolves to { state, items, message, demo } and never throws.
  // state: empty | invalid | unserved | found | none | unavailable
  async function lookup(api, text, opts) {
    opts = opts || {};
    var q = parse(text), signal = { signal: opts.signal }, demo = api.mode === "fixture";
    var out = function (state, items, message) { return { state: state, items: items || [], message: message || "", demo: demo }; };
    if (q.kind === "empty") return out("empty", [], "Type a name, ticker, identifier or address first.");
    if (q.kind === "invalid" || q.kind === "unserved") return out(q.kind, [], q.message);

    // Asked for together with the first lookup, so that nobody waits for one after the other.
    var ratings = api.ratings({ limit: RATINGS, as_of: DAY.test(opts.asOf || "") ? opts.asOf + "T23:59:59.999Z" : null }, signal);
    var failed = null, items = [], seen = {}, tickerIds = [], total = null;
    var bad = function (r) {
      // not_found and a value the API calls invalid are answers; the rest are failures.
      if (!r.ok && r.error.kind !== "not_found" && r.error.kind !== "invalid") failed = failed || r.error;
      return !r.ok;
    };
    var add = function (it) { if (!seen[it.id]) { seen[it.id] = true; items.push(it); } };
    async function byIds(ids) {
      var rs = await Promise.all(ids.slice(0, MAX_CANDIDATES).filter(function (id) { return !seen[id]; }).map(function (id) { return api.asset(id, {}, signal); }));
      rs.forEach(function (r) { if (!bad(r)) add(fromRecord(r.data, opts.asOf)); });
    }
    // An issuer or custodian, then the assets linked to it.
    async function byEntity(id) {
      var e = await api.entity(id, {}, signal);
      if (bad(e)) return;
      var linked = e.data.assets || [];
      add({ type: "entity", id: e.data.id, name: e.data.display_name || e.data.legal_name || null, ticker: null, href: null, retired: null,
        note: plural(linked.length, "linked asset", "linked assets") });
      await byIds(linked.map(function (x) { return x.id; }));
    }
    var oldContract = {}; // asset id → day its searched contract was retired ("" when unknown)
    var usedOn = {}; // asset id → chains its searched address is in use on
    function candidates(r) {
      if (bad(r) || !r.data || !Array.isArray(r.data.candidates)) return [];
      var got = r.data.candidates.map(function (c) { return c.id; });
      if (r.data.by === "contract" && r.data.resolution === "tombstoned") got.forEach(function (id) { oldContract[id] = String((r.data.tombstone || {}).effective_at || "").slice(0, 10); });
      if (r.data.by === "address") r.data.candidates.forEach(function (c) {
        var inUse = (c.matches || []).filter(function (m) { return m.resolution !== "tombstoned"; });
        if (inUse.length) usedOn[c.id] = (usedOn[c.id] || []).concat(inUse.map(function (m) { return CHAIN_NAME[m.chain] || m.chain; }));
        else oldContract[c.id] = String((r.data.tombstone || {}).effective_at || "").slice(0, 10);
      });
      return got;
    }

    if (q.kind === "id") await byIds([q.id]);
    else if (q.kind === "entity") await byEntity(q.id);
    else if (q.kind === "contract") await byIds(candidates(await api.resolve({ chain: q.chain, address: q.address, standard: q.standard }, signal)));
    else if (q.kind === "provider") await byIds(candidates(await api.resolve({ provider: q.provider, provider_id: q.id }, signal)));
    else if (q.kind === "address") {
      var rs = await Promise.all(STANDARDS.map(function (std) { return api.resolve({ address: q.address, standard: std }, signal); }));
      var ids = [];
      rs.forEach(function (r) { candidates(r).forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id); }); });
      await byIds(ids);
    } else {
      var two = await Promise.all([q.ticker ? api.resolve({ ticker: q.ticker }, signal) : null, api.assets({ q: q.text, limit: LIST }, signal), api.resolve({ name: q.text }, signal)]);
      if (two[0]) tickerIds = candidates(two[0]);
      var list = bad(two[1]) ? [] : two[1].data, cov = two[1].ok && two[1].meta.coverage;
      total = cov && typeof cov.matched === "number" ? cov.matched : null;
      // Holders of the exact ticker first, then the other matches.
      list.filter(function (d) { return tickerIds.indexOf(d.id) >= 0; }).forEach(function (d) { add(fromRecord(d, opts.asOf)); });
      await byIds(tickerIds);
      // Then whoever carries exactly this name. Issuers and protocols are found only here.
      var named = candidates(two[2]).slice(0, MAX_CANDIDATES), before = items.length;
      await byIds(named.filter(function (id) { return /^(ast|col)_/.test(id); }));
      for (var i = 0; i < named.length; i++) {
        if (/^ent_/.test(named[i])) await byEntity(named[i]);
        // No route reads a protocol by id, so only what the search itself proved is shown.
        else if (/^prt_/.test(named[i])) add({ type: "protocol", id: named[i], name: q.text, ticker: null, href: null, retired: null });
      }
      // The total counts assets by ticker or display name; these are matches it does not hold.
      var text = q.text.toLowerCase();
      if (total != null) total += items.slice(before).filter(function (it) { return ((it.ticker || "") + " " + (it.name || "")).toLowerCase().indexOf(text) < 0 || !/^(ast|col)_/.test(it.id); }).length;
      list.forEach(function (d) { add(fromRecord(d, opts.asOf)); });
    }
    await rate(items, ratings);
    if (opts.signal && opts.signal.aborted) return out("aborted");

    items.forEach(function (it) {
      if (usedOn[it.id]) it.note = "Uses this address on " + usedOn[it.id].filter(function (c, i, all) { return all.indexOf(c) === i; }).join(", ") + ".";
      else if (oldContract[it.id] != null) it.note = "The contract you searched for was retired" + (oldContract[it.id] ? " on " + oldContract[it.id] : "") + ". This is the asset it belonged to.";
    });
    var found = items.length;
    var gap = failed ? " Part of the search did not answer, so this list may be incomplete." : "";
    if (q.kind === "address") {
      add({ type: "wallet", id: q.address, name: null, ticker: null, href: "/dashboard/score/?wallet=" + q.address, retired: null, note: "Any address can be read as a wallet. This does not say it is one." });
      return out("found", items, (found ? plural(found, "asset uses", "assets use") + " this contract address." : failed ? "The contract lookup did not answer, so an asset may still use this address."
        : "No asset in the directory uses this contract address, on any EVM chain.") + (found ? gap : "") + " You can also open it as a wallet.");
    }
    if (!found) {
      if (failed) {
        return out("unavailable", [], failed.kind === "rate_limited"
          ? "Too many searches just now." + (failed.retryAfter ? " Try again in " + failed.retryAfter + " seconds." : " Try again in a minute.")
          : "The directory could not be searched. This does not mean the subject is missing. Try again.");
      }
      return out("none", [], "Nothing in the directory matches “" + String(text).trim() + "”. It lists catalogued subjects, not every asset that exists.");
    }
    if (tickerIds.length > 1) {
      var others = found - tickerIds.length;
      return out("found", items, tickerIds.length + " assets use the ticker " + q.ticker.toUpperCase() + ". Choose the one you mean." + (others > 0 ? " " + plural(others, "other match", "other matches") + " by name." : "") + gap);
    }
    var more = total != null && total > LIST && total > found;
    return out("found", items, (more ? "Showing " + found + " of " + total + " matches. Type more of the name to narrow it." : plural(found, "match", "matches") + ".") + gap);
  }

  function itemHtml(it, asOf) {
    var label = it.name || (it.type === "wallet" ? "Open as a wallet" : "Name not recorded");
    var h = '<li class="ss-item" data-type="' + esc(it.type) + '" data-id="' + esc(it.id) + '"><span class="ss-type">' + esc(TYPE[it.type]) + "</span> " +
      (it.href ? '<a href="' + esc(it.href) + '">' + esc(label) + "</a>" : "<strong>" + esc(label) + "</strong>") +
      (it.ticker ? " " + esc(it.ticker) : "") + ' <span class="ss-id">' + esc(it.id) + "</span>";
    if (it.rating !== undefined) h += ratingHtml(it.rating);
    if (it.retired) {
      var s = it.retired.successor;
      h += '<span class="ss-note" data-retired>Retired' + (it.retired.date ? " " + esc(it.retired.date) : "") + (it.retired.reason ? ": " + esc(it.retired.reason) : "") + ". " +
        (s ? "Replaced by " + (assetHref(s) ? '<a href="' + esc(assetHref(s, asOf)) + '">' + esc(s) + "</a>" : esc(s)) + "." : "No replacement is recorded.") + "</span>";
    }
    if (it.note) h += '<span class="ss-note">' + esc(it.note) + "</span>";
    if (!it.href && (it.type === "nft_collection" || it.type === "protocol")) h += '<span class="ss-note">' + (it.type === "protocol" ? "Protocols" : "Collections") + " have no page of their own yet.</span>";
    return h + "</li>";
  }

  root.DefiSubjectSearch = { parse: parse, lookup: lookup, itemHtml: itemHtml };

  // ---- The field --------------------------------------------------------------
  var doc = root.document, form = doc && doc.querySelector("[data-subject-search]");
  if (!form) return;
  var input = form.querySelector("input"), status = form.querySelector("[data-ss-status]"), list = form.querySelector("[data-ss-results]");
  var here = doc.currentScript.src; // the other scripts sit beside this one
  var live = root.DEFI_RESEARCH_LIVE === true, client = null, running = null;

  function script(name) {
    return new Promise(function (resolve, reject) {
      var s = doc.createElement("script");
      s.src = new URL(name, here).href; s.onload = resolve;
      s.onerror = function () { s.remove(); reject(new Error(name)); };
      doc.head.appendChild(s);
    });
  }
  async function loadDirectory() {
    await script("subject-search-demo-data.js");
    return root.DefiSearchDirectory;
  }
  async function getClient() {
    if (client) return client;
    if (!root.DefiApi) await script("api-client.js");
    if (!live && !root.DefiSearchDemo) await script("subject-search-demo.js");
    client = live ? root.DefiApi.create({ mode: "live", base: root.DEFI_API_BASE || "" })
      : root.DefiApi.create({ mode: "fixture", fixtures: root.DefiSearchDemo.fixtures(loadDirectory) });
    return client;
  }
  function show(state, message, items, asOf) {
    form.setAttribute("data-state", state);
    status.textContent = message;
    list.innerHTML = (items || []).map(function (it) { return itemHtml(it, asOf); }).join("");
    list.hidden = !(items && items.length);
  }
  // The entry is replaced, not added: a search is no step to go back through.
  function remember(text) {
    var u = new URL(root.location.href), was = u.href;
    if (text) u.searchParams.set("find", text); else u.searchParams.delete("find");
    if (u.href !== was) root.history.replaceState(root.history.state, "", u.href);
  }
  function clear() {
    if (running) running.abort();
    running = null;
    form.removeAttribute("aria-busy");
    remember("");
    show("idle", "");
  }

  async function search() {
    if (running) running.abort();
    var ctl = running = new AbortController(), text = input.value;
    remember(text.trim());
    // On a dated research page a result opens at that date.
    var asOf = root.location.pathname.indexOf("/research/") === 0 ? new URLSearchParams(root.location.search).get("as_of") : null;
    if (text.trim()) { form.setAttribute("aria-busy", "true"); show("loading", "Searching…"); }
    var r;
    try { r = await lookup(await getClient(), text, { signal: ctl.signal, asOf: asOf }); }
    catch (err) { r = { state: "unavailable", items: [], message: "The search could not start. Check your connection and try again." }; }
    if (ctl.signal.aborted || running !== ctl) return; // a newer search owns the field
    form.removeAttribute("aria-busy");
    show(r.state, (r.demo && r.state === "found" ? "Demo data: invented assets and figures. " : "") + r.message, r.items, asOf);
  }
  form.addEventListener("submit", function (e) { e.preventDefault(); search(); });
  // Escape clears the results; the arrows move between the field and the links.
  form.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && form.getAttribute("data-state") !== "idle") { e.preventDefault(); clear(); input.focus(); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    var stops = [input].concat(Array.prototype.slice.call(list.querySelectorAll("a"))), i = stops.indexOf(doc.activeElement);
    var next = i < 0 ? null : stops[i + (e.key === "ArrowDown" ? 1 : -1)];
    if (next) { e.preventDefault(); next.focus(); }
  });

  var asked = new URLSearchParams(root.location.search).get("find");
  if (asked && asked.trim()) { input.value = asked; search(); }
})(typeof window !== "undefined" ? window : globalThis);
