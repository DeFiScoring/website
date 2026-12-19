// Builds the #744 permissions-step prototype from the real evaluator.
//
//   node scripts/build-prototype-744.mjs          writes prototype/744/permissions-step.html
//   node scripts/build-prototype-744.mjs --check  exits 1 if the page is stale
//
// The decisions shown are computed here by worker/lib/field-permissions.js
// over test/fixtures/field-permissions/specimens.json, then embedded as JSON.
// The page fetches nothing, so no font, script or API call leaves the browser.
// It is a research prototype with simulated data: noindex, a banner, not
// linked from the site, and robots.txt already disallows /prototype/.
// Browser check: test/field-permissions-ui.cjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as F from "../worker/lib/field-permissions.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/field-permissions/specimens.json"), "utf8"));
const ctx = { register: fx.register, policies: fx.policies };
const AT = Date.parse("2026-12-16T10:00:00Z");
const clone = (v) => JSON.parse(JSON.stringify(v));

async function build() {
  const data = {};
  for (const [id, spec] of Object.entries(fx.specimens)) {
    const internal = F.renderArtifact(spec, ctx, { ...spec.request, audience: "internal", channel: "internal_display", at: AT, mode: "fixture" });
    const views = { preview: view(spec, internal, "internal_display") };
    const recipient = {};
    for (const ch of ["pdf_shared", "csv"]) {
      const r = F.renderArtifact(spec, ctx, { ...spec.request, channel: ch, at: AT, mode: "fixture" });
      recipient[ch] = { ...view(spec, r, ch), text: F.serialize(r, ch === "csv" ? "csv" : "print") };
      // The page must carry no restricted value in a recipient view.
      const leak = F.findForbidden(JSON.stringify(recipient[ch]), r.forbidden);
      if (leak.length) throw new Error(`recipient view of ${id}/${ch} would leak ${leak.length} value(s)`);
    }
    views.recipient = recipient;
    // Distribution: the working path and rights revoked during render.
    const job = await F.enqueueDistribution(spec, ctx, { ...spec.request, channel: "pdf_shared", at: AT, mode: "fixture" });
    const ok = await F.renderDistribution(job, spec, ctx, { recipient_id: spec.request.recipient_id, at: AT + 60_000, store: new Map() });
    const revoked = clone(fx.policies);
    revoked.policies.push({ ...clone(revoked.policies.find((p) => p.policy_id === "pol-venue-quote")), version: 2, status: "revoked", decision_ref: "dec_syn0301" });
    const blocked = await F.renderDistribution(job, spec, { register: fx.register, policies: revoked }, { recipient_id: spec.request.recipient_id, at: AT + 60_000, store: new Map() });
    views.distribution = {
      ok: { disposition: ok.disposition, token: ok.download.token.slice(0, 11) + "…" },
      blocked: { disposition: blocked.disposition, reason: blocked.reason, fields: blocked.fields, download: blocked.download },
    };
    data[id] = { kind: spec.kind, artifact_id: spec.artifact_id, as_of: spec.as_of, views };
  }
  return page(data);
}

function view(spec, r, channel) {
  return {
    channel,
    rows: spec.fields.map((f) => {
      const d = r.decisions[f.key];
      const shown = d.decision === "allow" || d.decision === "redact";
      const line = r.surfaces.body.find((l) => l.startsWith(f.label + ":"));
      return {
        key: f.key, label: f.label, decision: d.decision,
        text: shown ? line.slice(f.label.length + 2).replace(/ \(Data: [^)]*\)$/, "") : null,
        reason: shown ? null : F.reasonText(d.reason), reason_code: d.reason,
        attribution: shown ? d.attribution : null, policy: d.policy_id ? `${d.policy_id} v${d.policy_version}` : "none on record", replay: d.replay_class,
      };
    }),
    subtotals: Object.entries(r.subtotals).map(([k, s]) => ({ key: k, label: spec.subtotals.find((x) => x.key === k).label, ...s })),
    attributions: r.attributions,
  };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function page(data) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Report permissions step · #744 prototype</title>
<style>
:root{--bg:#0b0d10;--panel:#14181d;--line:#2a3038;--text:#e8eaed;--muted:#a9b1bb;--ok:#7ee2a8;--warn:#ffd166;--bad:#ff8a8a;--focus:#5cc8ff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
a,button,input,select{font:inherit;color:inherit}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.bar{display:flex;flex-wrap:wrap;gap:4px 12px;padding:8px 16px;background:#1c1a0c;border-bottom:1px solid #6b5a0a;color:#fde68a;font-size:14px}
main{max-width:1440px;margin:0 auto;padding:16px}
h1{font-size:1.25rem;margin:0 0 4px}
h2{font-size:1.05rem;margin:0 0 8px}
p{margin:0 0 8px}
.muted{color:var(--muted)}
fieldset{border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:0 0 12px;min-width:0}
legend{padding:0 4px;color:var(--muted);font-size:14px}
.choices{display:flex;flex-wrap:wrap;gap:8px 16px}
.choices label{display:inline-flex;align-items:center;gap:6px;min-height:44px}
.panes{display:grid;grid-template-columns:1fr;gap:12px}
.pane{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px;min-width:0}
.pane[hidden]{display:none}
@media (min-width:1024px){.panes.compare{grid-template-columns:1fr 1fr}.panes.compare .pane[hidden]{display:block}}
dl{margin:0}
.row{display:grid;grid-template-columns:minmax(0,1fr);gap:2px;padding:8px 0;border-top:1px solid var(--line)}
.row:first-child{border-top:0}
dt{font-weight:600}
dd{margin:0;overflow-wrap:anywhere}
.tag{display:inline-block;font-size:13px;border:1px solid currentColor;border-radius:4px;padding:0 6px;margin-right:6px}
.allow{color:var(--ok)}.redact{color:var(--warn)}.withhold,.deny{color:var(--bad)}
.meta{font-size:13px;color:var(--muted)}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#0f1216;border:1px solid var(--line);border-radius:6px;padding:8px;font-size:13px;margin:8px 0 0}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}
button,.btn{min-height:44px;padding:8px 14px;border-radius:6px;border:1px solid var(--line);background:#1d232a;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center}
button.primary{background:#16415a;border-color:#2b6f93}
#status{min-height:1.5em;margin-top:8px}
.state{margin-top:16px}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{border:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top}
</style>
</head>
<body>
<div class="bar" role="note"><strong>Research prototype</strong><span>Simulated data · not the DeFi Scoring product · issue #744</span><span>Decisions computed by worker/lib/field-permissions.js from synthetic fixtures</span></div>
<main>
<h1>Permissions step</h1>
<p class="muted">Check what each audience and format may receive before you generate or send a report. As of <span id="asof"></span>.</p>
<p><a class="btn" href="#sections" id="back-edit">Back to edit sections</a></p>

<fieldset><legend>Report</legend><div class="choices" id="specimen-choices"></div></fieldset>
<fieldset><legend>Preview as</legend><div class="choices">
<label><input type="radio" name="view" value="internal" checked> Internal preview</label>
<label><input type="radio" name="view" value="recipient"> Authorized recipient</label>
<label><input type="radio" name="view" value="compare"> Side by side</label>
</div></fieldset>
<fieldset><legend>Recipient format</legend><div class="choices">
<label><input type="radio" name="format" value="pdf_shared" checked> Print</label>
<label><input type="radio" name="format" value="csv"> CSV</label>
<label><input type="radio" name="format" value="summary"> Mobile summary</label>
</div></fieldset>

<div class="panes" id="panes">
<section class="pane" id="pane-internal" aria-labelledby="h-internal"><h2 id="h-internal">Internal preview</h2><div class="body"></div></section>
<section class="pane" id="pane-recipient" aria-labelledby="h-recipient" hidden><h2 id="h-recipient">As the authorized recipient</h2><div class="body"></div></section>
</div>

<div class="actions">
<label style="display:inline-flex;align-items:center;gap:6px;min-height:44px"><input type="checkbox" id="sim-expire"> Simulate: permission revoked during render</label>
<button class="primary" id="generate" type="button">Generate recipient download</button>
<button id="retry" type="button" hidden>Retry after review</button>
</div>
<div id="status" role="status" aria-live="polite"></div>
<div id="download"></div>

<section class="state" id="sections" aria-labelledby="h-states"><h2 id="h-states">State table</h2>
<table><thead><tr><th scope="col">State</th><th scope="col">What the recipient gets</th><th scope="col">Recovery</th></tr></thead><tbody>
<tr><td>Allowed</td><td>The value, with its mandatory attribution</td><td>None needed</td></tr>
<tr><td>Derivative only</td><td>A permitted derived form (for example rounded to 1,000)</td><td>None needed</td></tr>
<tr><td>Withheld</td><td>"Withheld" and the reason; the subtotal is revised and its coverage stated</td><td>Edit sections, or ask the data steward to review the terms</td></tr>
<tr><td>Blocked during render</td><td>No file; nothing to download or reuse</td><td>Retry after review; the form is kept</td></tr>
</tbody></table></section>
</main>
<script id="data" type="application/json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>
<script>
(function () {
  var DATA = JSON.parse(document.getElementById('data').textContent);
  var ids = Object.keys(DATA);
  var host = document.getElementById('specimen-choices');
  function node(tag, attrs, text) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { if (attrs[k] != null) n.setAttribute(k, String(attrs[k])); });
    if (text != null) n.textContent = text;
    return n;
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  ids.forEach(function (id, i) {
    var l = document.createElement('label');
    var input = node('input', { type: 'radio', name: 'specimen', value: id });
    if (i === 0) input.checked = true;
    l.appendChild(input);
    l.appendChild(document.createTextNode(' ' + DATA[id].kind));
    host.appendChild(l);
  });
  function val(name) { return document.querySelector('input[name="' + name + '"]:checked').value; }
  var WORD = { allow: 'Allowed', redact: 'Derivative only', withhold: 'Withheld', deny: 'Denied' };
  function rows(v) {
    var dl = document.createElement('dl');
    v.rows.forEach(function (r) {
      var shown = r.text !== null;
      var div = node('div', { class: 'row', 'data-key': r.key, 'data-decision': r.decision });
      div.appendChild(node('dt', null, r.label));
      var dd = document.createElement('dd');
      dd.appendChild(node('span', { class: 'tag ' + r.decision }, WORD[r.decision]));
      dd.appendChild(document.createTextNode(shown ? String(r.text) : 'Withheld: ' + r.reason));
      div.appendChild(dd);
      var meta = (r.attribution ? r.attribution + ' · ' : '') + 'Policy ' + r.policy + ' · replay ' + String(r.replay).replace('_', ' ');
      div.appendChild(node('dd', { class: 'meta' }, meta));
      dl.appendChild(div);
    });
    v.subtotals.forEach(function (s) {
      var t = s.state === 'withheld' ? 'Withheld (coverage ' + s.coverage + ')' : s.text + (s.state === 'revised' ? ' (revised coverage ' + s.coverage + '; excludes ' + s.excludes.join(', ') + ')' : ' (coverage ' + s.coverage + ')');
      var div = node('div', { class: 'row', 'data-key': s.key, 'data-state': s.state });
      div.appendChild(node('dt', null, s.label));
      div.appendChild(node('dd', null, t));
      dl.appendChild(div);
    });
    return dl;
  }
  function render() {
    var d = DATA[val('specimen')];
    document.getElementById('asof').textContent = d.as_of.replace('T', ' ').replace('Z', ' UTC');
    var mode = val('view'), fmt = val('format');
    var internal = document.getElementById('pane-internal'), recipient = document.getElementById('pane-recipient');
    internal.hidden = mode === 'recipient';
    recipient.hidden = mode === 'internal';
    document.getElementById('panes').classList.toggle('compare', mode === 'compare');
    var ib = internal.querySelector('.body');
    clear(ib);
    ib.appendChild(rows(d.views.preview));
    var rv = d.views.recipient[fmt === 'csv' ? 'csv' : 'pdf_shared'];
    var rb = recipient.querySelector('.body');
    clear(rb);
    if (fmt === 'summary') {
      var shown = rv.rows.filter(function (r) { return r.text !== null; }).length;
      rb.appendChild(node('p', null, shown + ' of ' + rv.rows.length + ' fields shown; ' + (rv.rows.length - shown) + ' withheld with a reason.'));
      rb.appendChild(rows(rv));
    } else {
      rb.appendChild(rows(rv));
      rb.appendChild(node('pre', { 'aria-label': fmt === 'csv' ? 'CSV text' : 'Print text' }, rv.text));
    }
  }
  document.querySelectorAll('input[type=radio]').forEach(function (i) { i.addEventListener('change', function () { render(); }); });
  var status = document.getElementById('status'), dl = document.getElementById('download'), retry = document.getElementById('retry');
  document.getElementById('generate').addEventListener('click', function () {
    var d = DATA[val('specimen')].views.distribution;
    clear(dl);
    if (document.getElementById('sim-expire').checked) {
      status.textContent = 'Download blocked: permission changed after the request was queued (' + d.blocked.fields.join(', ') + '). No file was created.';
      retry.hidden = false;
    } else {
      status.textContent = 'Download ready (simulated). Reference ' + d.ok.token + '.';
      var a = node('a', { class: 'btn', id: 'download-link', href: '#download' }, 'Download recipient copy (simulated)');
      dl.appendChild(a);
      retry.hidden = true;
    }
  });
  retry.addEventListener('click', function () {
    document.getElementById('sim-expire').checked = false;
    status.textContent = 'Terms reviewed. Choices kept; generate again when ready.';
    retry.hidden = true;
    document.getElementById('generate').focus();
  });
  render();
})();
</script>
</body>
</html>
`;
}

const file = path.join(root, "prototype/744/permissions-step.html");
const html = await build();
if (process.argv.includes("--check")) {
  const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (cur !== html) { console.error("prototype/744/permissions-step.html is stale: run node scripts/build-prototype-744.mjs"); process.exit(1); }
  console.log("prototype/744/permissions-step.html is current");
} else {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, html);
  console.log("wrote prototype/744/permissions-step.html");
}
