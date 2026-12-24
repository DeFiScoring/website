/* DeFi Scoring – admin-step-up.js (#242)
 *
 * Confirms one sensitive admin change with a wallet signature. Contract:
 * docs/step-up.md. The server decides whether a change needs it; this file
 * only answers a `step_up_required`:
 *
 *   AdminStepUp.run({ api, send, action, resource, payload, change })
 *     → the server's answer, or null when the person cancelled
 *
 * `send(extra)` performs the change. It is called once without a grant and
 * again with one, so a change that needs no step-up behaves as before. The
 * form behind the dialog is never touched: cancelling or running out of time
 * loses nothing that was typed.
 */
(function (root) {
  "use strict";
  var doc = root.document;
  var REFUSED = {
    step_up_required: "", challenge_expired: "The request ran out of time. Nothing was changed.",
    signature_mismatch: "That signature is not from the wallet of this account. Nothing was changed.",
    challenge_principal_mismatch: "This request belongs to another account. Nothing was changed.",
    challenge_cancelled: "The request was cancelled. Nothing was changed.",
    step_up_unavailable: "Confirming with a wallet is not set up, so this change cannot be made now. Other pages still work.",
    step_up_method_unavailable_for_principal: "This account has no wallet that can confirm the change.",
  };
  var FINAL = ["step_up_unavailable", "step_up_method_unavailable_for_principal"];
  var GRANT = { grant_expired: "The confirmation ran out of time. Nothing was changed.", grant_consumed: "The confirmation was already used. Reload to see the current state before you try again." };

  function code(body) { return body && typeof body.error === "string" ? body.error : ""; }
  function isStepUpError(body) { return Object.prototype.hasOwnProperty.call(REFUSED, code(body)); }
  function el(tag, attrs, text) {
    var n = doc.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    if (text != null) n.textContent = text;
    return n;
  }
  function post(api, step, data) { return api("/api/admin/step-up/" + step, { method: "POST", body: JSON.stringify(data) }); }

  async function sign(statement) {
    var eth = root.ethereum, wallet = (/^Wallet: (0x[0-9a-f]{40})$/m.exec(statement) || [])[1];
    if (!eth) throw { say: "No wallet was found in this browser. Open this page in the browser that has your wallet." };
    var accounts;
    try { accounts = await eth.request({ method: "eth_requestAccounts" }); }
    catch (e) { throw { say: "The wallet did not connect. Nothing was changed." }; }
    var mine = (accounts || []).filter(function (a) { return String(a).toLowerCase() === wallet; })[0];
    if (!mine) throw { say: "Switch your wallet to " + wallet + ", then sign again." };
    try { return await eth.request({ method: "personal_sign", params: [statement, mine] }); }
    catch (e) { throw { say: "You did not sign. Nothing was changed." }; }
  }

  /** One dialog. Resolves with a grant id, or null when closed without one. */
  function confirm(o, note) {
    return new Promise(function (resolve) {
      var back = doc.activeElement, challenge = null, busy = false, done = false;
      var box = el("dialog", { "class": "ds-stepup", "aria-labelledby": "su-title", "aria-describedby": "su-status" });
      var status = el("p", { id: "su-status", role: "status", "class": "ds-stepup__status" });
      var list = el("dl"), pre = el("pre", { id: "su-statement", tabindex: "0", "aria-label": "Text you sign" });
      [["Change", o.change.what], ["Now", o.change.before], ["After", o.change.after], ["Reason", o.change.reason]].forEach(function (r) {
        if (r[1]) { list.appendChild(el("dt", null, r[0])); list.appendChild(el("dd", null, r[1])); }
      });
      var go = el("button", { type: "button", "class": "ds-admin__btn ds-admin__btn--primary", id: "su-sign" }, "Sign with wallet");
      var no = el("button", { type: "button", "class": "ds-admin__btn", id: "su-cancel" }, "Cancel");
      var row = el("div", { "class": "ds-stepup__row" });
      row.appendChild(no); row.appendChild(go);
      [el("h2", { id: "su-title" }, "Confirm this change"), list, pre, status, row].forEach(function (n) { box.appendChild(n); });
      pre.hidden = true;

      function finish(grant) {
        if (done) return;
        done = true;
        if (!grant && challenge) post(o.api, "cancel", { challenge_id: challenge.challenge_id }).catch(function () { /* it expires by itself */ });
        box.close(); box.remove();
        if (back && back.isConnected) back.focus();
        resolve(grant);
      }
      function failed(e) {
        if (e && e.status === 401) return finish(null);              // the console has already gone back to its sign-in card
        if (e && e.status === 403 && !isStepUpError(e.body)) return finish(null);
        var c = code(e && e.body);
        status.textContent = (e && e.say) || REFUSED[c] || "No usable answer. Nothing was changed. Try again.";
        if (!(e && e.say)) { challenge = null; pre.hidden = true; }  // a new request is needed
        if (FINAL.indexOf(c) >= 0) { go.hidden = true; no.textContent = "Close"; no.focus(); return; }
        go.textContent = challenge ? "Sign with wallet" : "Ask again";
      }
      async function ask() {
        challenge = await post(o.api, "challenge", { action: o.action, resource: o.resource, payload: o.payload });
        pre.textContent = challenge.statement; pre.hidden = false;
        go.textContent = "Sign with wallet";
        status.textContent = "Read the text above, then sign it in your wallet. It costs nothing and is valid until " + new Date(challenge.expires_at).toISOString().slice(11, 16) + " UTC.";
      }
      async function step(fn) {
        if (busy || done) return;
        busy = true; go.setAttribute("aria-disabled", "true");
        try { await fn(); } catch (e) { if (!done) failed(e); }
        busy = false; go.removeAttribute("aria-disabled");
      }
      go.addEventListener("click", function () {
        step(challenge ? async function () {
          status.textContent = "Waiting for your wallet.";
          var c = challenge, signature = await sign(c.statement);
          if (done) return;
          var v = await post(o.api, "verify", { challenge_id: c.challenge_id, signature: signature });
          challenge = null;
          finish(v.grant_id);
        } : ask);
      });
      no.addEventListener("click", function () { finish(null); });
      box.addEventListener("cancel", function (e) { e.preventDefault(); finish(null); });   // Escape
      doc.body.appendChild(box);
      box.showModal(); go.focus();
      if (note) { status.textContent = note; go.textContent = "Ask again"; } else step(ask);
    });
  }

  async function run(o) {
    var extra = {};
    for (;;) {
      try { return await o.send(extra); }
      catch (e) {
        if (!isStepUpError(e && e.body) || !o.api) throw e;
        if (code(e.body) !== "step_up_required") throw Object.assign(e, { message: REFUSED[code(e.body)] });
        var grant = await confirm(o, GRANT[e.body.reason] || (extra.step_up_grant ? "The confirmation was not accepted. Nothing was changed." : ""));
        if (!grant) return null;
        extra = { step_up_grant: grant };
      }
    }
  }

  root.AdminStepUp = { run: run, isStepUpError: isStepUpError };
})(window);
