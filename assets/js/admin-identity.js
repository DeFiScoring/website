/* DeFi Scoring – admin-identity.js (#238)
 *
 * The console's Identity section: register a passkey, use it in this session,
 * and, for whoever verifies people, propose, activate, suspend and revoke a
 * link. Contract: docs/architecture/verified-identity.md. The server decides
 * everything; this file shows its answer and runs the browser's passkey step.
 *
 *   AdminIdentity.load({ api, toast, askReason, user })   draw the section
 *   AdminIdentity.clear()     access ended: drop everything shown
 *   AdminIdentity.say(body)   a sentence for an identity refusal, else ""
 *
 * A refusal, a missing table and a failed request are each said as such. None
 * is shown as an empty list. Nothing is kept in the browser.
 */
(function (root) {
  "use strict";
  var doc = root.document, BASE = "/api/admin/identity", o = null, run = 0;
  var SAY = {
    identity_link_required: "Your identity has not been verified, so you cannot make changes. Open Identity to register a passkey.",
    identity_link_pending: "Your identity check is not finished, so you cannot make changes yet.",
    identity_link_expired: "Your identity check has expired. Another owner has to check you again.",
    identity_link_suspended: "Your verified identity is suspended. Ask another owner.",
    identity_link_revoked: "Your verified identity was revoked. It cannot be restored for this account.",
    identity_link_unavailable: "Your verified identity could not be read, so changes are refused. Try again.",
    identity_method_unavailable: "The way you were verified is not accepted here.",
    identity_passkey_required: "Use your passkey first: open Identity and choose “Use passkey”.",
    identity_store_missing: "The identity tables are not in the database yet.",
    identity_option_unrecorded: "The owner has not recorded how people are verified here.",
    link_lifetime_unset: "The owner has not set how long a verified identity lasts, so nobody can be activated.",
    passkey_host_unset: "The owner has not set the passkey host, so passkeys cannot be used yet.",
    staff_role_required: "Only people with a staff role can store a passkey.",
    passkey_not_enrolled: "This passkey is not the one your verifier confirmed.",
    passkey_already_registered: "This passkey is already registered.",
    passkey_from_other_session: "A passkey registered in another session is waiting. If that was not you, sign out everywhere, then register again.",
    passkey_challenge_expired: "The request ran out of time. Try again.",
    passkey_challenge_used: "That request was already used. Try again.",
    passkey_challenge_not_found: "That request is no longer valid. Try again.",
    passkey_origin_mismatch: "Passkeys do not work on this address of the site.",
    passkey_user_unverified: "Your device did not check that it was you. Use a passkey with a PIN, fingerprint or face.",
    passkey_key_unsupported: "This kind of passkey is not supported.",
    passkey_signature_invalid: "The passkey was not accepted.",
    passkey_counter_not_increasing: "The passkey was refused because it may have been copied. Tell another owner.",
    verifier_is_candidate: "You cannot verify yourself. Another owner has to do it.",
    self_change: "You cannot change your own link. Another owner has to do it.",
    activator_not_verifier: "Only the person who proposed this link can activate it.",
    verification_failed: "That fingerprint is not a waiting passkey of this account. Compare it again.",
    record_ref_invalid: "The record reference needs 8 to 128 letters, digits or . _ : - and must not hold personal data.",
    method_class_not_in_option: "That way of checking is not accepted here.",
    principal_not_found: "There is no account with that id.",
    invalid_transition: "The link has changed. Reload to see it.",
    version_conflict: "Someone else changed this link. Reload to see it.",
    reason_required: "A reason is required.",
  };
  var STATE = { none: "Not verified", pending: "Waiting for activation", active: "Verified", expired: "Expired", suspended: "Suspended", revoked: "Revoked" };
  var KEY = { registered: "Waiting for a verifier", proposed: "Waiting for activation", active: "In use" };
  var METHOD = { passkey_in_person: "In person", passkey_remote: "By video" };

  function has(m, k) { return Object.prototype.hasOwnProperty.call(m, k); }
  function code(b) { return b ? [b.reason, b.error].filter(function (c) { return typeof c === "string" && has(SAY, c); })[0] || "" : ""; }
  function say(b) { var c = code(b); return c ? SAY[c] : ""; }
  function why(e) {
    if (e && e.say) return e.say;
    if (say(e && e.body)) return say(e.body);
    if (e && e.status === 403) return "Your role does not allow this. Nothing was changed.";
    if (e && e.status === 429) return "Too many attempts. Wait a minute, then try again.";
    return e && e.status ? "It did not work. Nothing was changed. Try again." : "No answer. Reload to see whether it was saved.";
  }
  function el(tag, attrs, kids) {
    var n = doc.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { if (attrs[k] != null) n.setAttribute(k, attrs[k]); });
    [].concat(kids == null ? [] : kids).forEach(function (k) { n.appendChild(typeof k === "object" ? k : doc.createTextNode(String(k))); });
    return n;
  }
  function button(id, text, fn, label) {
    var b = el("button", { type: "button", "class": "ds-admin__btn", id: id, "aria-label": label }, text);
    b.addEventListener("click", fn);
    return b;
  }
  function when(ms) { return ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "—"; }
  function groups(f) { return String(f || "").replace(/(.{4})(?=.)/g, "$1 "); }
  function bytes(s) { return Uint8Array.from(root.atob(s.replace(/-/g, "+").replace(/_/g, "/")), function (c) { return c.charCodeAt(0); }); }
  function text(buf) { return root.btoa(String.fromCharCode.apply(null, new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
  function call(path, data) { return o.api(BASE + path, data ? { method: "POST", body: JSON.stringify(data), stay: true } : { stay: true }); }
  var said = 0;
  function tell(message) { said++; var s = doc.getElementById("identity-status"); if (s) s.textContent = message; }

  /** One action at a time; the outcome is always said. */
  var busy = false;
  async function act(fn) {
    if (busy) return;
    busy = true;
    try { await fn(); } catch (e) { tell(why(e)); }
    busy = false;
  }

  // ---- the browser's passkey step ----
  function device(kind, request) {
    if (!root.PublicKeyCredential || !root.navigator.credentials) return Promise.reject({ say: "This browser has no passkeys. Use a current browser." });
    return root.navigator.credentials[kind]({ publicKey: request }).catch(function (e) {
      throw { say: e && e.name === "SecurityError" ? SAY.passkey_origin_mismatch : "The passkey step was cancelled or ran out of time. Nothing was changed." };
    });
  }
  async function register() {
    tell("Waiting for your device.");
    var c = await call("/passkey/challenge", { kind: "register" });
    var made = await device("create", {
      challenge: bytes(c.challenge), rp: { id: c.rp_id, name: "DeFi Scoring admin" },
      // A new handle each time: the same one would overwrite the passkey still in use.
      user: { id: root.crypto.getRandomValues(new Uint8Array(32)), name: "DeFi Scoring admin", displayName: "DeFi Scoring admin" },
      pubKeyCredParams: c.algorithms.map(function (a) { return { type: "public-key", alg: a }; }),
      authenticatorSelection: { userVerification: "required", residentKey: "preferred" }, attestation: "none",
    });
    await call("/passkey/register", { challenge_id: c.challenge_id, response: { id: made.id, client_data: text(made.response.clientDataJSON), attestation: text(made.response.attestationObject) } });
    await draw("Passkey stored. It gives no access yet: read its fingerprint to the person who verifies you.");
  }
  async function use() {
    tell("Waiting for your device.");
    var c = await call("/passkey/challenge", { kind: "assert" });
    var got = await device("get", { challenge: bytes(c.challenge), rpId: c.rp_id, userVerification: "required", allowCredentials: [{ type: "public-key", id: bytes(c.credential_id) }] });
    await call("/passkey/assert", { challenge_id: c.challenge_id, response: { id: got.id, client_data: text(got.response.clientDataJSON), authenticator_data: text(got.response.authenticatorData), signature: text(got.response.signature) } });
    await draw("Passkey accepted for this session.");
  }

  // ---- your own link ----
  function own(me) {
    var rows = [["Account id", el("code", null, o.user.id)], ["Status", STATE[me.state] || "Unknown"]];
    if (me.expires_at) rows.push([me.state === "expired" ? "Ended" : "Ends", when(me.expires_at)]);
    if (me.state === "active") rows.push(["Passkey in this session", me.passkey_used_at ? "Used " + when(me.passkey_used_at) : "Not used yet"]);
    rows.push(["Required for changes", me.mode === "off" ? "Not yet" : me.mode === "warn" ? "Not yet, only logged" : "Yes"]);
    var dl = el("dl", { "class": "ds-identity__facts" });
    rows.forEach(function (r) { dl.appendChild(el("dt", null, r[0])); dl.appendChild(el("dd", null, r[1])); });
    var keys = me.passkeys.length
      ? el("ul", { "class": "ds-identity__keys" }, me.passkeys.map(function (k) {
        return el("li", null, [el("code", null, groups(k.fingerprint)), " " + (KEY[k.status] || "Unknown") + (k.syncable ? ", can be copied to your other devices" : "") +
          (k.status === "registered" && !k.this_session ? ". Registered in another session. If that was not you, sign out everywhere and register again." : "")]);
      }))
      : el("p", null, "No passkey yet.");
    var row = el("div", { "class": "ds-identity__row" });
    if (me.state === "active" && me.passkeys.some(function (k) { return k.status === "active"; })) row.appendChild(button("identity-use", "Use passkey", function () { act(use); }));
    if (me.state !== "revoked") row.appendChild(button("identity-register", me.passkeys.length ? "Register a new passkey" : "Register a passkey", function () { act(register); }));
    return [el("h3", null, "Your identity"), dl, el("h4", null, "Your passkeys"), keys, row];
  }

  // ---- other people ----
  function change(link, to) {
    return act(async function () {
      var who = link.principal_id, words = { activate: "Activate", suspend: "Suspend", revoke: "Revoke" }[to];
      var reason = o.askReason(words + " the verified identity of account " + who);
      if (!reason) return;
      var send = function (extra) { return call("/" + encodeURIComponent(who) + "/" + to, Object.assign({ reason: reason }, extra)); };
      var after = { activate: "active", suspend: "suspended", revoke: "revoked" }[to];
      var saved = await root.AdminStepUp.run({
        api: o.api, send: send, action: to === "activate" ? "roles.grant" : "roles.revoke", resource: { principal_id: who },
        payload: { identity_link: to === "activate" ? "activate" : after, version: link.version },
        change: { what: words + " the verified identity of account " + who, before: STATE[link.state] || "Unknown", after: STATE[after], reason: reason },
      });
      if (!saved) return tell("Nothing was changed.");
      await draw("Saved: " + who + " is now “" + STATE[after] + "”.");
    });
  }
  var MAY = { pending: ["activate", "revoke"], active: ["suspend", "revoke"], suspended: ["activate", "revoke"], expired: ["revoke"] };
  function people(links) {
    if (!links.length) return el("p", null, "Nobody has a verified identity yet.");
    var body = el("tbody", null, links.map(function (l) {
      var mine = l.principal_id === o.user.id;
      var buttons = mine ? "This is you" : el("div", { "class": "ds-identity__row" }, (MAY[l.state] || []).map(function (to) {
        return button(null, { activate: "Activate", suspend: "Suspend", revoke: "Revoke" }[to], function () { change(l, to); }, { activate: "Activate", suspend: "Suspend", revoke: "Revoke" }[to] + " " + l.principal_id);
      }));
      return el("tr", { "data-principal": l.principal_id }, [
        el("td", { "class": "mono" }, l.principal_id), el("td", null, STATE[l.state] || "Unknown"), el("td", null, METHOD[l.method_class] || "Other"),
        el("td", { "class": "mono" }, l.verifier_id), el("td", null, when(l.expires_at)), el("td", null, buttons)]);
    }));
    var head = el("thead", null, el("tr", null, ["Account", "Status", "Checked", "Verified by", "Ends", "Actions"].map(function (h) { return el("th", { scope: "col" }, h); })));
    return el("div", { "class": "ds-admin__table-wrap", role: "region", tabindex: "0", "aria-labelledby": "identity-people" }, el("table", { "class": "ds-admin__table" }, [head, body]));
  }
  function field(id, label, input, hint) {
    input.id = id;
    if (hint) input.setAttribute("aria-describedby", id + "-hint");
    return el("div", { "class": "ds-identity__field" }, [el("label", { "for": id }, label), input].concat(hint ? el("p", { id: id + "-hint" }, hint) : []));
  }
  function proposal() {
    var text = function () { return el("input", { type: "text", required: "", autocomplete: "off", spellcheck: "false" }); };
    var who = text(), print = text(), ref = text(), reason = text();
    var how = el("select", null, Object.keys(METHOD).map(function (k) { return el("option", { value: k }, METHOD[k]); }));
    var form = el("form", { id: "identity-propose", "class": "ds-identity__form" }, [
      el("h4", null, "Verify someone"),
      el("p", null, "Check the person first. They read you the account id and the passkey fingerprint from their own screen."),
      field("identity-who", "Their account id", who), field("identity-print", "Fingerprint on their screen", print, "16 characters. Spaces do not matter."),
      field("identity-how", "How you checked them", how), field("identity-ref", "Reference to the private record", ref, "Never a name, address or document number."),
      field("identity-reason", "Reason, stored in the audit log", reason),
      el("div", { "class": "ds-identity__row" }, el("button", { type: "submit", "class": "ds-admin__btn ds-admin__btn--primary" }, "Propose link")),
    ]);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      act(async function () {
        var id = who.value.trim();
        await call("/" + encodeURIComponent(id) + "/propose", { fingerprint: print.value.replace(/\s/g, "").toLowerCase(), method_class: how.value, record_ref: ref.value.trim(), reason: reason.value.trim() });
        await draw("Proposed. Activate " + id + " below to finish; you confirm it with your wallet.");
      });
    });
    return form;
  }

  // ---- drawing ----
  async function draw(message) {
    var at = ++run, heard = said, box = doc.getElementById("identity-body");
    var parts, links = null, refused = "";
    try {
      var me = await call("");
      parts = own(me);
      try { links = (await call("/links")).links; }
      catch (e) {
        if (e && e.status === 401) return;
        refused = say(e && e.body) || (e && e.status === 403 ? "Your role cannot see other people’s links." : "Other people’s links could not be loaded. Choose Refresh to try again.");
      }
      if (links && !Array.isArray(links)) { links = null; refused = "Other people’s links could not be loaded. Choose Refresh to try again."; }
      parts = parts.concat(el("h3", { id: "identity-people" }, "Other people"), links ? [people(links), proposal()] : el("p", null, refused));
    } catch (e) {
      if (e && e.status === 401) return;                                    // the console is back at its sign-in card
      message = e && e.status === 404 ? "Verified identity is not switched on here." : say(e && e.body) || "Your identity status could not be loaded. Choose Refresh to try again.";
      parts = [];
    }
    if (at !== run) return;                                                 // a later drawing has started
    var kept = box.contains(doc.activeElement) ? doc.activeElement.id : "";  // a keyboard user stays on the same button
    box.replaceChildren.apply(box, parts);
    if (kept && doc.getElementById(kept)) doc.getElementById(kept).focus();
    if (message || said === heard) tell(message || "");                      // an action answered meanwhile: keep its words
    if (message && parts.length) doc.getElementById("identity-status").focus();
  }

  /** Access ended: drop what is shown, and any answer still on its way. */
  function clear() {
    run++;
    var box = doc.getElementById("identity-body");
    if (box) box.replaceChildren();
    tell("");
  }

  root.AdminIdentity = { say: say, clear: clear, load: function (ctx) { o = ctx; tell("Loading…"); return draw(""); } };
})(window);
