/* ---------------------------------------------------------------------------
   Wallet bar / picker — drives the top-of-dashboard wallet UI.
   ---------------------------------------------------------------------------
   Reads/writes:
     - DefiAuth state (sign-in, link, unlink)
     - window.DefiState.wallet (legacy global used by every dashboard page)

   Markup expectations (rendered by _includes/dashboard/wallet-bar.html):
     #defi-wallet-status     — pill showing connection state
     #defi-connect-btn       — "Sign in" / "Connect" primary action
     #defi-scan-btn          — "Scan" button (handled by other JS)
     #defi-wallet-picker     — outer container of the dropdown
     #defi-wallet-picker-toggle — button that opens the dropdown
     #defi-wallet-picker-menu   — the dropdown itself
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
    var list = $("#defi-wallet-picker-list");
    var tierPill = $("#defi-tier-pill");

    if (s.sessionExpired) { renderExpired(); return; }
    var notice = $("#defi-session-ended");
    if (notice) notice.hidden = true;

    if (!s.isSignedIn) {
      if (status) {
        status.textContent = "Not signed in";
        status.className = "defi-wallet-status defi-wallet-status--disconnected";
      }
      if (connect) {
        connect.textContent = "Sign in";
        connect.disabled = false;
        connect.dataset.action = "signin";
      }
      if (scan) scan.disabled = true;
      if (picker) picker.style.display = "none";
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

    if (status) {
      status.textContent = active ? fmtAddr(active) : "Signed in · no linked wallet";
      status.className = "defi-wallet-status defi-wallet-status--connected";
      status.title = active || "";
    }
    if (connect) {
      connect.textContent = active ? "Switch" : "Link wallet";
      connect.disabled = false;
      connect.dataset.action = active ? "toggle-picker" : "link";
    }
    if (scan) scan.disabled = !active;

    if (tierPill) {
      tierPill.style.display = "inline-flex";
      tierPill.textContent = tierLabel(s.tier);
      tierPill.className = "defi-tier-pill defi-tier-pill--" + (s.tier || "free");
    }

    if (picker) picker.style.display = "";
    if (list) {
      list.innerHTML = s.wallets.map(function (w) {
        var isActive = w.wallet_address === active;
        var primaryFlag = w.is_primary ? '<span class="defi-wallet-flag">primary</span>' : "";
        var unlink = w.is_primary ? "" :
          '<button type="button" class="defi-wallet-item__unlink" data-unlink="' + w.wallet_address + '" title="Unlink">×</button>';
        // Inline rename pencil — opens prompt() on click. Keeps the markup
        // tiny; a richer inline-edit UX can replace this later without
        // changing the API surface.
        var rename =
          '<button type="button" class="defi-wallet-item__rename" data-rename="' + w.wallet_address +
          '" title="Rename / add tags">✎</button>';
        return (
          '<li class="defi-wallet-item' + (isActive ? " is-active" : "") + '">' +
            '<button type="button" class="defi-wallet-item__pick" data-pick="' + w.wallet_address + '">' +
              '<span class="defi-wallet-item__addr">' + fmtAddr(w.wallet_address) + '</span>' +
              (w.label ? '<span class="defi-wallet-item__label">' + escapeHtml(w.label) + '</span>' : "") +
              primaryFlag +
            '</button>' +
            rename +
            unlink +
          '</li>'
        );
      }).join("");
    }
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
    if (status) {
      status.textContent = "Session ended";
      status.className = "defi-wallet-status defi-wallet-status--disconnected";
      status.title = "";
    }
    if (connect) {
      connect.textContent = "Sign in again";
      connect.disabled = false;
      connect.dataset.action = "signin";
    }
    if (scan) scan.disabled = true;
    closePicker();
    if (picker) picker.style.display = "none";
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

  /* window.prompt() and window.confirm() block the main thread for as long as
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
    unsupported_chain: "Switch to Ethereum or Base in your wallet, then try linking again.",
    wallet_chain_changed: "Your wallet changed networks. Try linking again on the network you want to use.",
    wallet_chain_unavailable: "Could not read the wallet network. Unlock your wallet and try again.",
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
      var snap = window.DefiAuth.snapshot();
      if (snap.wallets.some(function (w) { return w.wallet_address === addr.toLowerCase(); })) {
        toast("That wallet is already linked.", "warn");
        return;
      }
      var signer = await window.DefiWallet.signingContext();
      await window.DefiAuth.linkWallet(addr, signer.signMessage, null, signer);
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
        // Not an ended session, although auth.js takes every 401 of this route
        // for one: the menu comes back when the page is loaded again.
        console.warn("[dashboard] signature not accepted:", d.error);
        toast("The signature was not accepted, so nothing was linked. Reload this page, then try again and approve the request within 5 minutes.", "bad");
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

  /**
   * Rename + retag a linked wallet via PATCH /api/wallets/{addr}.
   * Two prompts (label, comma-separated tags). Empty input clears the field.
   * After success we ask DefiAuth to re-fetch the wallet list so the UI
   * reflects the new label without a page reload.
   */
  async function doRename(addr) {
    await yieldToPaint();
    var snap = window.DefiAuth.snapshot();
    var current = (snap.wallets || []).find(function (w) { return w.wallet_address === addr; }) || {};
    var newLabel = window.prompt(
      "Label for " + fmtAddr(addr) + " (e.g. \"Cold storage\"). Leave blank to clear.",
      current.label || ""
    );
    if (newLabel === null) return; // cancelled
    var currentTags = Array.isArray(current.tags) ? current.tags.join(", ") : "";
    var newTagsRaw = window.prompt(
      "Comma-separated tags (e.g. \"defi, treasury, ledger\"). Leave blank to clear.",
      currentTags
    );
    if (newTagsRaw === null) return;
    var newTags = newTagsRaw.split(",").map(function (t) { return t.trim(); }).filter(Boolean);

    try {
      var res = await fetch("/api/wallets/" + encodeURIComponent(addr), {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: newLabel.trim() || null, tags: newTags }),
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data.success) throw new Error(data.error || ("HTTP " + res.status));
      toast("Label and tags saved.", "ok");
      if (typeof window.DefiAuth.refresh === "function") {
        await window.DefiAuth.refresh();
      }
    } catch (e) {
      sayFailed(e, "the change", "saved");
    }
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

  function closePicker() {
    var menu = $("#defi-wallet-picker-menu");
    if (menu) menu.classList.remove("is-open");
    var toggle = $("#defi-wallet-picker-toggle");
    if (toggle) toggle.setAttribute("aria-expanded", "false");
  }
  function togglePicker() {
    var menu = $("#defi-wallet-picker-menu");
    if (!menu) return;
    var open = menu.classList.toggle("is-open");
    var toggle = $("#defi-wallet-picker-toggle");
    if (toggle) toggle.setAttribute("aria-expanded", open ? "true" : "false");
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
      else if (action === "toggle-picker") togglePicker();
      return;
    }
    if (t.closest("#defi-wallet-picker-toggle")) { togglePicker(); return; }
    if (t.closest("#defi-wallet-picker-add")) { closePicker(); doAddWallet(); return; }
    if (t.closest("#defi-wallet-picker-signout")) { closePicker(); doSignOut(); return; }
    var pick = t.closest("[data-pick]");
    if (pick) { doPick(pick.dataset.pick); return; }
    var unlink = t.closest("[data-unlink]");
    if (unlink) { ev.preventDefault(); doUnlink(unlink.dataset.unlink); return; }
    var rename = t.closest("[data-rename]");
    if (rename) { ev.preventDefault(); doRename(rename.dataset.rename); return; }
    // Click outside the picker closes it
    if (!t.closest("#defi-wallet-picker")) closePicker();
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closePicker();
  });

  window.addEventListener("defi:session-expired", renderExpired);

  if (window.DefiAuth) {
    // dashboard.js loads after this file. If the session answered first, the
    // wallet had nowhere to go, so hand it over now, an ended session included:
    // the page then says the session ended, not "sign in" (#1043).
    document.addEventListener("defi:state-ready", function () {
      var s = window.DefiAuth.snapshot();
      if (!s.ready) return;
      setLegacyWallet(s.isSignedIn ? activeWallet(s) : "");
      render(s);
    });
    window.DefiAuth.subscribe(render);
    window.DefiAuth.init().then(function () {
      render(window.DefiAuth.snapshot());
    });
  }
})();
