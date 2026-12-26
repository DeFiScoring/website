/* ---------------------------------------------------------------------------
   Wallet bar / picker — drives the top-of-dashboard wallet UI.
   ---------------------------------------------------------------------------
   Reads/writes:
     - DefiAuth state (sign-in, link, unlink)
     - window.DefiState.wallet (legacy global used by every dashboard page)

   Markup expectations (rendered by _includes/dashboard/wallet-bar.html):
     #defi-wallet-status     — says "Not signed in" or "Session ended"
     #defi-connect-btn       — "Sign in", or "Link a wallet" while none is linked
     #defi-scan-btn          — "Refresh" or the page's own scan, on the pages
                               that answer it (handled by dashboard.js)
     #defi-wallet-picker     — outer container of the menu
     #defi-wallet-picker-toggle — the wallet in use; opens the menu
     #defi-wallet-picker-menu   — the menu itself
     #defi-wallet-picker-list   — <ul> populated with linked wallets
     #defi-wallet-picker-add    — "Add wallet" button inside the menu
     #defi-wallet-picker-signout — "Sign out" link inside the menu
     #defi-tier-pill            — chip showing Free/Pro/Plus
--------------------------------------------------------------------------- */
(function () {
  "use strict";

  function $(s, r) { return (r || document).querySelector(s); }
  function fmtAddr(a) { return a ? a.slice(0, 6) + "…" + a.slice(-4) : ""; }
  function tierLabel(t) { return t ? (t[0].toUpperCase() + t.slice(1)) : "Free"; }

  function toast(msg, kind) { window.DefiToast(msg, kind); }

  // True from the moment a session ends until a live one is rendered again.
  var ended = false;

  function setLegacyWallet(addr, force) {
    if (!window.DefiState) return;
    var current = window.DefiState.wallet || "";
    var next = addr || "";
    if (!force && current.toLowerCase() === next.toLowerCase()) return;
    if (typeof window.DefiState.setWallet === "function") {
      window.DefiState.setWallet(next || null);
    }
  }

  // The linked wallet in use, or the primary one if that is not linked.
  function activeWallet(s) {
    var primary = s.primaryWallet || (s.wallets[0] && s.wallets[0].wallet_address) || null;
    var active = window.DefiState && window.DefiState.wallet ? window.DefiState.wallet.toLowerCase() : primary;
    return s.wallets.some(function (w) { return w.wallet_address === active; }) ? active : primary;
  }

  /* ---------- render ---------- */

  function render(s) {
    var status = $("#defi-wallet-status");
    var connect = $("#defi-connect-btn");
    var scan = $("#defi-scan-btn");
    var picker = $("#defi-wallet-picker");
    var toggle = $("#defi-wallet-picker-toggle");
    var tierPill = $("#defi-tier-pill");

    if (s.sessionExpired) { renderExpired(); return; }
    var notice = $("#defi-session-ended");
    if (notice) notice.hidden = true;
    // The check failed, which is not "signed out": the wallet stays, and
    // session-gate.js says so in the bar.
    if (!s.isSignedIn && s.error) return;

    if (!s.isSignedIn) {
      // Closed while its button can still be seen, so that the focus has a place.
      var lost = menuHasFocus();
      closePicker();
      if (status) {
        status.hidden = false;
        status.textContent = "Not signed in";
        status.className = "defi-wallet-status defi-wallet-status--disconnected";
      }
      if (connect) {
        connect.textContent = "Sign in";
        connect.hidden = false;
        connect.dataset.action = "signin";
      }
      if (scan) scan.hidden = true;
      if (picker) picker.style.display = "none";
      if (lost && connect) connect.focus();
      if (tierPill) tierPill.style.display = "none";
      setLegacyWallet("");
      return;
    }

    // Signed in again: the pages behind the notice still say "session ended",
    // so announce the wallet even if it is the same one, and they reload (#1043).
    var recovered = ended;
    ended = false;
    var active = activeWallet(s);
    setLegacyWallet(active, recovered);

    // An empty list means "none linked" only when the list was read.
    var unread = s.walletsError != null;
    if (status) { status.hidden = true; status.textContent = ""; }
    if (toggle) {
      var name = active ? fmtAddr(active) : unread ? "Wallets not read" : "No wallet linked";
      toggle.textContent = name;
      toggle.setAttribute("aria-label", name + ", wallet menu");
      toggle.title = active || "";
    }
    if (connect) {
      connect.textContent = "Link a wallet";
      connect.disabled = false;
      connect.hidden = !!active || unread;
      connect.dataset.action = "link";
    }
    if (scan) scan.hidden = !active;

    if (tierPill) {
      tierPill.style.display = "inline-flex";
      tierPill.textContent = tierLabel(s.tier);
      tierPill.className = "defi-tier-pill defi-tier-pill--" + (s.tier || "free");
    }

    if (picker) picker.style.display = "";
    renderList(s, active, unread);
  }

  /* ---------- the list in the menu ---------- */

  // The wallet whose label is being edited, or null.
  var editing = null;
  var drawn = "";

  // Icons are drawn here, so that a button has a picture before any other
  // script has loaded, and the same one on every system.
  var ICON = {
    edit: '<path d="M4 20h4L19 9l-4-4L4 16z"></path>',
    unlink: '<path d="M6 6l12 12M18 6L6 18"></path>',
  };
  function iconButton(kind, addr, label) {
    return '<button type="button" class="defi-wallet-item__' + kind + '" data-' + (kind === "edit" ? "rename" : kind) + '="' + escapeHtml(addr) +
      '" aria-label="' + escapeHtml(label + " " + fmtAddr(addr)) + '" title="' + label + '">' +
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICON[kind] + "</svg></button>";
  }

  function rowHtml(w, active) {
    var addr = w.wallet_address, isActive = addr === active;
    var tags = Array.isArray(w.tags) ? w.tags.join(", ") : "";
    return '<button type="button" class="defi-wallet-item__pick" data-pick="' + escapeHtml(addr) + '"' + (isActive ? ' aria-current="true"' : "") + ">" +
        '<span class="defi-wallet-item__addr">' + escapeHtml(fmtAddr(addr)) + "</span>" +
        (w.label ? '<span class="defi-wallet-item__label">' + escapeHtml(w.label) + "</span>" : "") +
        (tags ? '<span class="defi-wallet-item__label">Tags: ' + escapeHtml(tags) + "</span>" : "") +
        (isActive || w.is_primary ? '<span class="defi-wallet-item__flags">' +
          (isActive ? '<span class="defi-wallet-flag">In use</span>' : "") +
          (w.is_primary ? '<span class="defi-wallet-flag">Primary</span>' : "") + "</span>" : "") +
      "</button>" +
      iconButton("edit", addr, "Edit label of") +
      (w.is_primary ? "" : iconButton("unlink", addr, "Unlink"));
  }

  function formHtml(w) {
    return '<form class="defi-wallet-edit" data-edit="' + escapeHtml(w.wallet_address) + '">' +
      '<span class="defi-wallet-item__addr">' + escapeHtml(fmtAddr(w.wallet_address)) + "</span>" +
      '<label for="defi-wallet-edit-label">Label</label>' +
      '<input class="defi-input" id="defi-wallet-edit-label" maxlength="80" autocomplete="off" placeholder="Cold storage" value="' + escapeHtml(w.label || "") + '">' +
      '<label for="defi-wallet-edit-tags">Tags, with commas between them</label>' +
      '<input class="defi-input" id="defi-wallet-edit-tags" autocomplete="off" placeholder="treasury, ledger" aria-describedby="defi-wallet-edit-error" value="' +
        escapeHtml(Array.isArray(w.tags) ? w.tags.join(", ") : "") + '">' +
      '<p class="defi-field-error" id="defi-wallet-edit-error" role="alert"></p>' +
      '<div class="defi-wallet-edit__actions"><button type="submit" class="defi-btn defi-btn--primary">Save</button>' +
      '<button type="button" class="defi-btn defi-btn--ghost" data-edit-cancel>Cancel</button></div></form>';
  }

  // Drawn again only when something in it changed: a session check that found
  // nothing new must not take the focus or a half-typed label away.
  function renderList(s, active, unread) {
    var list = $("#defi-wallet-picker-list");
    if (!list) return;
    if (editing && !s.wallets.some(function (w) { return w.wallet_address === editing; })) editing = null;
    var now = JSON.stringify([s.wallets, active, unread, editing]);
    if (now === drawn || (editing && list.querySelector('[data-edit="' + editing + '"]'))) return;
    drawn = now;
    var held = list.contains(document.activeElement) ? document.activeElement.dataset : null;
    list.innerHTML = s.wallets.length ? s.wallets.map(function (w) {
      var isActive = w.wallet_address === active;
      return '<li class="defi-wallet-item' + (isActive ? " is-active" : "") + '">' + (w.wallet_address === editing ? formHtml(w) : rowHtml(w, active)) + "</li>";
    }).join("") : '<li class="defi-wallet-picker__none">' +
      (unread ? "Your linked wallets could not be read. Reload the page to try again." : "None yet.") + "</li>";
    if (!held) return;
    var same = held.unlink ? '[data-unlink="' + held.unlink + '"]' : held.rename ? '[data-rename="' + held.rename + '"]' : "[data-pick]";
    (list.querySelector(same) || firstInMenu()).focus();
  }

  function setEditing(addr) {
    var was = editing;
    editing = addr;
    drawn = "";
    var list = $("#defi-wallet-picker-list");
    if (list) list.innerHTML = "";
    render(window.DefiAuth.snapshot());
    var next = addr ? $("#defi-wallet-edit-label") : $('[data-rename="' + was + '"]');
    if (next && menuIsOpen()) next.focus();
  }

  /* A data call answered 401 while the bar still showed a live session
     (#1043). Stop presenting the wallet and the plan as signed in, and show
     the one shared notice. The legacy wallet is left alone so the page does
     not reload its data into an empty state behind the notice. */
  function signInHref() {
    var here = location.pathname + location.search + location.hash;
    return "/account/?next=" + encodeURIComponent(here);
  }

  function renderExpired() {
    ended = true;
    var status = $("#defi-wallet-status");
    var connect = $("#defi-connect-btn");
    var scan = $("#defi-scan-btn");
    var picker = $("#defi-wallet-picker");
    var tierPill = $("#defi-tier-pill");
    var quota = $("#defi-quota-widget");
    var notice = $("#defi-session-ended");
    var lost = menuHasFocus() || (document.activeElement || {}).id === "defi-wallet-picker-toggle"; // hidden with the menu
    closePicker();
    if (status) {
      status.hidden = false;
      status.textContent = "Session ended";
      status.className = "defi-wallet-status defi-wallet-status--disconnected";
    }
    if (connect) {
      connect.textContent = "Sign in again";
      connect.hidden = false;
      connect.dataset.action = "signin";
    }
    if (scan) scan.hidden = true;
    if (picker) picker.style.display = "none";
    if (lost && connect) connect.focus();
    if (tierPill) tierPill.style.display = "none";
    if (quota) quota.style.display = "none";
    if (notice) {
      var link = $("#defi-session-ended-signin");
      if (link) link.setAttribute("href", signInHref());
      notice.hidden = false;
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }

  /* ---------- interactions ---------- */

  /* window.confirm() blocks the main thread for as long as
     the dialog is open -- i.e. for the user's entire reading-and-typing time.
     Every caller below is reached from the document-level click delegate at the
     bottom of this file, and INP runs from the click to the next paint after
     its handlers finish, so a blocking dialog opened inside that task charges
     the whole human dwell to the interaction. Because the listener is on
     `document`, the browser attributes it to the root element -- which is
     exactly the "html.translated-ltr" element Cloudflare measured at 1,000ms.

     Yielding a frame first lets the interaction finish and paint; the dialog
     then opens in a later task and its duration is nobody's INP. */
  function yieldToPaint() {
    return new Promise(function (r) { requestAnimationFrame(function () { setTimeout(r, 0); }); });
  }

  // Why a change was not made, in words. DefiAuth throws it as `code`,
  // and a request that got no answer throws a TypeError.
  var REASON = {
    wallet_owned_by_another_user: "That wallet is linked to another account, so it was not linked to yours.",
    last_signin_method: "That wallet is your only way to sign in, so it was not unlinked. Add another way under Manage account first.",
    cannot_unlink_primary_wallet: "That is your main wallet, so it cannot be unlinked.",
    recent_signin_required: "That needs a recent sign-in, so nothing was changed. Sign out, sign in again, then try within 10 minutes.",
    wallet_not_found: "That wallet is no longer linked to your account, so nothing was saved.",
  };
  function sayFailed(e, what, done) {
    var code = String((e && (e.code || e.message)) || "");
    var status = e instanceof TypeError ? 0 : window.DefiAuth.isSessionExpired() ? 401 : 500;
    var why = window.DefiToast.whyNot({ __status: status, error: code }, what, done);
    toast(REASON[code] || why, "bad");
  }

  async function doAddWallet() {
    try {
      var addr = await window.DefiWallet.connect();
      if (!addr) return;
      addr = addr.toLowerCase();
      var snap = window.DefiAuth.snapshot();
      if (snap.wallets.some(function (w) { return w.wallet_address === addr; })) {
        toast("That wallet is already linked.", "warn");
        return;
      }
      await window.DefiAuth.linkWallet(addr, window.DefiWallet.signMessage);
      toast("Linked " + fmtAddr(addr) + ".", "ok");
    } catch (e) {
      var d = (e && e.detail) || {};
      if (d.error === "wallet_limit_reached") {
        toast("Your " + tierLabel(d.current_tier) + " plan includes " + d.limit + " linked wallet" + (d.limit === 1 ? "" : "s") +
          " and you have " + d.current + ", so nothing was linked. " +
          (d.current_tier === "free" ? "Choose a larger plan to link more."
          : "Unlink " + (d.current > d.limit ? d.current - d.limit + 1 : "one") + " to make room" + (d.current_tier === "pro" ? ", or choose a larger plan." : ".")), "warn");
      } else if (e && (typeof e.code === "number" || e.code === "user_rejected_signature")) {
        // Wallets refuse with a number: declined, or another request is open.
        console.warn("[dashboard] not signed:", e);
        toast("Your wallet did not sign the request, so nothing was linked. Try again and approve it there.", "warn");
      } else if (d.__status === 401 && d.error !== "unauthorized") {
        console.warn("[dashboard] signature not accepted:", d.error);
        toast("The signature was not accepted, so nothing was linked. You are still signed in. Try again and approve the request within 5 minutes.", "bad");
      } else sayFailed(e, "the wallet", "linked");
    }
  }

  async function doUnlink(addr) {
    await yieldToPaint();
    if (!window.confirm("Unlink " + fmtAddr(addr) + "? Alert rules for it are turned off. " +
        "You can link it again later, but its rules stay off until you turn them on.")) return;
    try {
      var off = (await window.DefiAuth.unlinkWallet(addr)).deactivated_alert_rules;
      toast("Unlinked " + fmtAddr(addr) + "." + (off ? " " + off + (off === 1 ? " alert rule" : " alert rules") + " for it turned off." : ""), "ok");
    } catch (e) {
      sayFailed(e, "the wallet", "unlinked");
    }
  }

  // PATCH /api/wallets/{addr}. The form stays, with what was typed, until the
  // change is saved.
  var saving = false;
  async function doSaveEdit(form) {
    if (saving) return;
    var addr = form.dataset.edit, field = $("#defi-wallet-edit-tags"), error = $("#defi-wallet-edit-error");
    var tags = field.value.split(",").map(function (t) { return t.trim(); }).filter(Boolean);
    // The service keeps the first 8 and drops the rest without saying so.
    var tooMany = tags.length > 8;
    error.textContent = tooMany ? "Up to 8 tags are kept, and there are " + tags.length + " here. Remove " + (tags.length - 8) + "." : "";
    field.setAttribute("aria-invalid", tooMany ? "true" : "false");
    if (tooMany) { field.focus(); return; }
    var save = form.querySelector("[type=submit]");
    saving = true;
    save.textContent = "Saving\u2026";
    try {
      var res = await fetch("/api/wallets/" + encodeURIComponent(addr), {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: $("#defi-wallet-edit-label").value.trim() || null, tags: tags }),
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data.success) throw new Error(data.error || ("HTTP " + res.status));
    } catch (e) {
      sayFailed(e, "the change", "saved");
      return;
    } finally {
      saving = false;
      save.textContent = "Save";
    }
    toast("Label and tags saved.", "ok");
    // Saved either way; a list that cannot be read now is drawn on the next visit.
    await window.DefiAuth.refresh().catch(function (e) { console.warn("[dashboard] wallets not read again:", e); });
    if (editing === addr) setEditing(null);
  }

  async function doSignOut() {
    try {
      await window.DefiAuth.signOut();
      toast("Signed out.", "ok");
      window.location.reload(); // the page still shows this person's data (#1043)
    } catch (e) {
      console.warn("[dashboard] not signed out:", e);
      toast(e instanceof TypeError
        ? "No answer from DeFi Scoring, so we can't tell whether you were signed out. Check your connection and try again."
        : "You were not signed out because of a problem on our side. Try again in a few minutes.", "bad");
    }
  }

  function doPick(addr) {
    setLegacyWallet(addr);
    closePicker();
    render(window.DefiAuth.snapshot());
    // Trigger a full refresh of dependent widgets
    try { window.dispatchEvent(new CustomEvent("defi:wallet-picked", { detail: { wallet: addr } })); } catch (e) {}
  }

  function menuIsOpen() { return !!$("#defi-wallet-picker-menu.is-open"); }
  function firstInMenu() { return $("#defi-wallet-picker-menu button, #defi-wallet-picker-menu a"); }
  // The focus is in the open menu, or was and has no other place: pressing on
  // an empty part of the page leaves it on <body> or on <main>.
  function menuHasFocus() {
    var at = document.activeElement;
    return menuIsOpen() && ($("#defi-wallet-picker-menu").contains(at) || !at || at === document.body || at.id === "defi-main");
  }

  // Whatever closes the menu, its button gets the focus back, unless the
  // reader has already gone to another control.
  function closePicker() {
    if (!menuIsOpen()) return;
    var back = menuHasFocus();
    var toggle = $("#defi-wallet-picker-toggle");
    $("#defi-wallet-picker-menu").classList.remove("is-open");
    toggle.setAttribute("aria-expanded", "false");
    if (back) toggle.focus();
    if (editing) setEditing(null);
  }
  function openPicker() {
    $("#defi-wallet-picker-menu").classList.add("is-open");
    $("#defi-wallet-picker-toggle").setAttribute("aria-expanded", "true");
    ($("#defi-wallet-picker-list [aria-current]") || firstInMenu()).focus();
  }

  /* ---------- wire up ---------- */

  document.addEventListener("click", function (ev) {
    var t = ev.target;
    if (t.closest("#defi-connect-btn")) {
      var btn = t.closest("#defi-connect-btn");
      var action = btn.dataset.action || "signin";
      if (action === "signin") {
        location.assign(signInHref());
      } else if (action === "link") doAddWallet();
      return;
    }
    if (t.closest("#defi-wallet-picker-toggle")) { if (menuIsOpen()) closePicker(); else openPicker(); return; }
    // [data-link-wallet] is the same action offered inside a page.
    if (t.closest("#defi-wallet-picker-add, [data-link-wallet]")) { closePicker(); doAddWallet(); return; }
    if (t.closest("#defi-wallet-picker-signout")) { closePicker(); doSignOut(); return; }
    var pick = t.closest("[data-pick]");
    if (pick) { doPick(pick.dataset.pick); return; }
    var unlink = t.closest("[data-unlink]");
    if (unlink) { ev.preventDefault(); doUnlink(unlink.dataset.unlink); return; }
    var rename = t.closest("[data-rename]");
    if (rename) { setEditing(rename.dataset.rename); return; }
    if (t.closest("[data-edit-cancel]")) { setEditing(null); return; }
    // Click outside the picker closes it
    if (!t.closest("#defi-wallet-picker")) closePicker();
  });

  document.addEventListener("submit", function (ev) {
    var form = ev.target.closest("[data-edit]");
    if (form) { ev.preventDefault(); doSaveEdit(form); }
  });

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" || !menuIsOpen()) return;
    // The first Escape leaves the form, the next one the menu.
    if (editing) setEditing(null); else closePicker();
  });

  // Tabbing past the end leaves the menu, so it closes.
  document.addEventListener("focusin", function (e) {
    if (menuIsOpen() && e.target.id !== "defi-main" && !e.target.closest("#defi-wallet-picker, .defi-toast")) closePicker();
  });

  window.addEventListener("defi:session-expired", renderExpired);

  if (window.DefiAuth) {
    // dashboard.js loads after this file. If the session answered first, the
    // wallet had nowhere to go, so hand it over now, an ended session included:
    // the page then says the session ended, not "sign in" (#1043). A check that
    // failed told us nothing about the wallet, so that one stays.
    document.addEventListener("defi:state-ready", function () {
      var s = window.DefiAuth.snapshot();
      if (!s.ready) return;
      if (s.isSignedIn || !s.error) setLegacyWallet(s.isSignedIn ? activeWallet(s) : "");
      render(s);
    });
    window.DefiAuth.subscribe(render);
    window.DefiAuth.init().then(function () {
      render(window.DefiAuth.snapshot());
    });
  }
})();
