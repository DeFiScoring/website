/* DeFiScoring – Admin SPA (vanilla JS, no build step)
 *
 * Reads SIWE session via the existing /api/auth/me cookie flow. The wire
 * type of user.is_admin is a JSON boolean (api.md); only `true` opens the
 * console, anything else (missing, 1, "true") renders the lockout card. If
 * any /api/admin/* call later answers 401/403 (session expired, flag
 * revoked) the page drops what it rendered and returns to the gate. Every
 * mutation goes through the /api/admin/* endpoints; this file is purely
 * a thin presentation layer over them.
 */
(function () {
  "use strict";

  // -- minimal helpers -----------------------------------------------------
  const $  = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function escapeHtml(s) {
    if (s == null) return "";
    return String(s)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function fmtTs(ms) {
    if (!ms) return "—";
    const d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "—";
    return d.toISOString().replace("T", " ").slice(0, 16) + "Z";
  }

  function shortAddr(addr) {
    if (!addr) return "—";
    const s = String(addr);
    return s.length > 14 ? s.slice(0, 6) + "…" + s.slice(-4) : s;
  }

  function pill(klass, label) {
    return `<span class="pill pill--${escapeHtml(klass)}">${escapeHtml(label)}</span>`;
  }

  function toast(message, isError) {
    // The page behind an open dialog is out of reach, so it is said inside.
    const modal = $("#admin-modal");
    if (isError && modal.open) { modalSays(message); return; }
    const el = $("#admin-toast");
    el.textContent = message;
    el.classList.toggle("is-error", !!isError);
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 3500);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      credentials: "include",
      headers: opts.body ? { "content-type": "application/json" } : {},
      ...opts,
    });
    let body;
    try { body = await res.json(); } catch { body = { success: false, error: "bad_response" }; }
    if (!res.ok || body.success === false) {
      const msg = (body && (body.error || body.detail)) || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.body = body;
      // A step-up refusal is about this one change, not about access (#242). So is
      // an identity refusal: the way on is the Identity section (#238). And with
      // staff roles, not_permitted means a role without this one action: other
      // sections still work (#239). A caller that shows a 403 itself passes `stay`.
      const why = res.status === 403 ? String(body?.reason || "") : "";
      const identity = /^identity_/.test(why) ? window.AdminIdentity?.say(body) : "";
      const oneAction = /^(not_permitted$|scope_mismatch$|separation_of_duties:)/.test(why);
      if (identity) { err.message = err.said = identity; if (!opts.stay) toast(identity, true); }
      else if (oneAction) err.message = err.said = "Your role does not include this.";
      const aboutThis = identity || oneAction || opts.stay || window.AdminStepUp?.isStepUpError(body);
      if (!opts.probe && (res.status === 401 || (res.status === 403 && !aboutThis)) && String(path).startsWith("/api/admin/")) {
        authLost(res.status);
      }
      throw err;
    }
    return body;
  }

  // -- session bootstrap ---------------------------------------------------
  let loadIdentity = () => {};
  async function bootstrap() {
    let me;
    try { me = await api("/api/auth/me"); }
    catch (e) {
      showGate("Sign in required", e.status === 401 ? SIGNED_OUT
        : "We could not check whether you are signed in. Reload this page, or sign in again.",
        "Sign in", SIGN_IN);
      return;
    }
    if (!isAdminSession(me)) {
      showGate("Admin access only",
        "This area is restricted to operators of DeFi Scoring. " +
        "If you believe this is a mistake, contact support.",
        "Back to dashboard", "/dashboard/",
        me && me.user ? "Signed in · no admin access" : "Not signed in");
      return;
    }
    renderMe(me.user);
    loadIdentity = () => window.AdminIdentity.load({ api, toast, askReason, user: me.user });
    wireTabs();
    wireFilters();
    showPages();
    // Initial load: users tab
    loadUsers();
  }

  // The four read-only pages exist only where the server switches them on. A
  // 403 is an answer of a page that is served; without an answer nothing is
  // linked, because a link must not lead to "Not found".
  async function showPages() {
    let served;
    try { await api("/api/admin/nodes", { probe: true }); served = true; }
    catch (e) { served = e.status === 403; }
    if (served && !gated) $("#admin-pages").hidden = false;
  }

  // What the page says to someone without a session, here and on the read-only
  // pages (admin-universe-view.js, admin-nodes-view.js). Signing in leads back.
  // It says nothing about changes: the list is read again right after one was saved.
  const SIGNED_OUT = "You are not signed in, or your session has ended. After you sign in you come back here.";
  const SIGN_IN = "/account/?next=%2Fadmin%2F";

  // Critical admin actions need a reason, stored with the audit row (#236).
  // Returns the trimmed reason, or null when the operator cancels.
  function askReason(label, previous) {
    const r = window.prompt(label + " — reason (recorded in the audit log):", previous || "");
    if (r == null) return null;
    const t = r.trim();
    if (!t) { toast("A reason is required", true); return null; }
    return t;
  }

  // The one place the wire contract is interpreted: boolean true, nothing else.
  function isAdminSession(me) {
    return !!(me && me.success !== false && me.user && me.user.is_admin === true);
  }

  // A privileged call was refused mid-session. Remove every rendered row,
  // modal and detail pane so no admin data stays on screen, then gate.
  let gated = false;
  function authLost(status) {
    if (gated) return;
    gated = true;
    $$(".ds-admin__panel tbody").forEach((tb) => { tb.innerHTML = ""; });
    $("#health-body").innerHTML = "";
    window.AdminIdentity?.clear();
    closeModal();
    if (status === 401) {
      showGate("Sign in required", SIGNED_OUT, "Sign in", SIGN_IN);
    } else {
      showGate("Admin access only",
        "This account no longer has access to this area. " +
        "If you believe this is a mistake, contact support.",
        "Back to dashboard", "/dashboard/", "Signed in · no admin access");
    }
  }

  // meLabel says what the header should report about the session: a signed-in
  // account without admin rights is not "Not signed in" (#1032).
  function showGate(title, msg, ctaText, ctaHref, meLabel) {
    $$(".ds-admin__panel").forEach((p) => p.classList.remove("is-active"));
    $("#admin-tabs").style.display = "none";
    $("#admin-me").innerHTML = `<span class="ds-admin__me-label">${escapeHtml(meLabel || "Not signed in")}</span>`;
    const gate = $("#admin-gate");
    $("#admin-gate-title").textContent = title;
    $("#admin-gate-msg").textContent   = msg;
    const cta = $("#admin-gate-cta");
    cta.textContent = ctaText;
    cta.href = ctaHref;
    gate.hidden = false;
    // Whatever had the focus is gone.
    if (gated) cta.focus();
  }

  function renderMe(user) {
    $("#admin-me").innerHTML =
      `<strong>${escapeHtml(shortAddr(user.primary_wallet))}</strong>` +
      "<span>admin</span>";   // no email here: it is a contact address, never proof of who someone is (#238)
  }

  // -- tab switching -------------------------------------------------------
  function wireTabs() {
    $("#admin-tabs").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-tab]");
      if (!btn) return;
      const tab = btn.dataset.tab;
      $$("#admin-tabs [data-tab]").forEach((b) => b.classList.toggle("is-active", b === btn));
      $$(".ds-admin__panel").forEach((p) =>
        p.classList.toggle("is-active", p.dataset.panel === tab));
      const loader = TAB_LOADERS[tab];
      if (loader) loader();
    });
  }

  function wireFilters() {
    $("#users-refresh").addEventListener("click", loadUsers);
    $("#users-q").addEventListener("input", debounce(loadUsers, 300));
    $("#subs-refresh").addEventListener("click", loadSubs);
    $("#subs-tier").addEventListener("change", loadSubs);
    $("#subs-status").addEventListener("change", loadSubs);
    $("#alerts-refresh").addEventListener("click", loadAlerts);
    $("#alerts-status").addEventListener("change", loadAlerts);
    $("#leads-refresh").addEventListener("click", loadLeads);
    $("#leads-q").addEventListener("input", debounce(loadLeads, 300));
    $("#leads-opted").addEventListener("change", loadLeads);
    $("#audit-refresh").addEventListener("click", loadAudit);
    $("#audit-action").addEventListener("input", debounce(loadAudit, 300));
    $("#audit-target").addEventListener("input", debounce(loadAudit, 300));
    $("#identity-refresh").addEventListener("click", () => loadIdentity());
    $("#retention-run").addEventListener("click", runRetention);
    // Modal close
    $("#admin-modal").addEventListener("click", (e) => {
      if (e.target.matches("[data-close]")) closeModal();
    });
    // Escape too: nothing of one account stays behind for the next.
    $("#admin-modal").addEventListener("close", (e) => { if (!e.target.open) clearModal(); });
  }

  function debounce(fn, ms) {
    let t;
    return function () {
      const args = arguments, ctx = this;
      clearTimeout(t);
      t = setTimeout(() => fn.apply(ctx, args), ms);
    };
  }

  // -- panel: users --------------------------------------------------------
  async function loadUsers() {
    const q = $("#users-q").value.trim();
    const tbody = $("#users-table tbody");
    tbody.innerHTML = `<tr><td colspan="9" style="color:var(--ds-muted)">Loading…</td></tr>`;
    let body;
    try { body = await api(`/api/admin/users?limit=100${q ? `&q=${encodeURIComponent(q)}` : ""}`); }
    catch (e) { if (gated) return; tbody.innerHTML = `<tr><td colspan="9" style="color:var(--ds-red)">${escapeHtml(e.message)}</td></tr>`; return; }
    const rows = body.users || [];
    if (!rows.length) { tbody.innerHTML = `<tr><td colspan="9" style="color:var(--ds-muted)">No users.</td></tr>`; return; }
    tbody.innerHTML = rows.map((u) => `
      <tr data-user-id="${escapeHtml(u.id)}">
        <td class="mono" title="${escapeHtml(u.primary_wallet)}">${escapeHtml(shortAddr(u.primary_wallet))}</td>
        <td>${escapeHtml(u.email || "—")}</td>
        <td>${pill(u.tier || "free", u.tier || "free")}</td>
        <td>${pill(u.sub_status || "—", u.sub_status || "—")}</td>
        <td>${escapeHtml(fmtTs(u.last_login_at))}</td>
        <td>${escapeHtml(fmtTs(u.created_at))}</td>
        <td>${u.is_admin ? "✓" : ""}</td>
        <td>${u.suspended_at ? `<span style="color:var(--ds-red)">suspended</span>` : ""}</td>
        <td><button class="ds-admin__btn" data-act="user-detail">Open</button></td>
      </tr>
    `).join("");
    tbody.addEventListener("click", onUserRowClick, { once: true });
  }

  async function onUserRowClick(e) {
    const tbody = $("#users-table tbody");
    // Re-attach delegated handler since we used { once: true } to refresh
    tbody.addEventListener("click", onUserRowClick, { once: true });
    const btn = e.target.closest("[data-act='user-detail']");
    if (!btn) return;
    const tr = e.target.closest("tr[data-user-id]");
    if (!tr) return;
    const userId = tr.dataset.userId;
    let detail;
    try { detail = await api(`/api/admin/users/${encodeURIComponent(userId)}`); }
    catch (err) { return toast(err.message, true); }
    showUserDetail(detail);
  }

  function showUserDetail(detail) {
    const u = detail.user, sub = detail.subscription;
    const wallets = (detail.wallets || []).map((w) =>
      `<li><code>${escapeHtml(w.wallet_address)}</code>${w.is_primary ? " (primary)" : ""}${w.label ? " · " + escapeHtml(w.label) : ""}</li>`
    ).join("");
    const notes = (detail.notes || []).map((n) =>
      `<div style="margin-bottom:10px;border-left:2px solid var(--ds-border);padding-left:10px">
        <div style="color:var(--ds-muted);font-size:12px">${escapeHtml(fmtTs(n.created_at))} · by ${escapeHtml(shortAddr(n.author_id))}</div>
        <div>${escapeHtml(n.body)}</div>
       </div>`
    ).join("") || `<div style="color:var(--ds-muted)">No notes yet.</div>`;
    openModal(`User · ${shortAddr(u.primary_wallet)}`, `
      <dl>
        <dt>User id</dt><dd class="mono">${escapeHtml(u.id)}</dd>
        <dt>Wallet</dt><dd class="mono">${escapeHtml(u.primary_wallet)}</dd>
        <dt>Email</dt><dd>${escapeHtml(u.email || "—")}</dd>
        <dt>Tier</dt><dd>${pill(sub?.tier || "free", sub?.tier || "free")}</dd>
        <dt>Status</dt><dd>${pill(sub?.status || "—", sub?.status || "—")}</dd>
        <dt>Created</dt><dd>${escapeHtml(fmtTs(u.created_at))}</dd>
        <dt>Last login</dt><dd>${escapeHtml(fmtTs(u.last_login_at))}</dd>
        <dt>Active sessions</dt><dd>${escapeHtml(String(detail.active_sessions || 0))}</dd>
        <dt>Suspended</dt><dd>${u.suspended_at ? "Yes (" + escapeHtml(fmtTs(u.suspended_at)) + ")" : "No"}</dd>
        <dt>Admin</dt><dd>${u.is_admin ? "Yes" : "No"}</dd>
      </dl>
      <h3>Wallets</h3>
      <ul style="font-size:12px;padding-left:18px;margin:0 0 14px">${wallets || "<li>—</li>"}</ul>
      <h3>Notes</h3>
      ${notes}
      <label for="user-note">Add an internal note (4,000 characters at most)</label>
      <textarea id="user-note"></textarea>
      <div class="row">
        <button type="button" class="ds-admin__btn ds-admin__btn--primary" id="user-save">Save note</button>
      </div>
      ${criticalHtml("Change this account", "A note you typed above is saved with the change.", `${u.suspended_at
          ? `<button type="button" class="ds-admin__btn ds-admin__btn--danger" id="user-unsuspend">Unsuspend</button>`
          : `<button type="button" class="ds-admin__btn ds-admin__btn--danger" id="user-suspend">Suspend</button>`}
        ${u.is_admin
          ? `<button type="button" class="ds-admin__btn ds-admin__btn--danger" id="user-demote">Revoke admin</button>`
          : `<button type="button" class="ds-admin__btn ds-admin__btn--danger" id="user-promote">Promote to admin</button>`}`)}
    `);
    const wrap = $("#admin-modal");
    const noteEl = wrap.querySelector("#user-note");

    async function patch(updates, label) {
      if (isSending()) return;
      const note = (noteEl.value || "").trim();
      const body = note ? { ...updates, note } : { ...updates };
      if ("suspended" in updates || "is_admin" in updates) {
        body.reason = modalReason();
        if (!body.reason) return;
      }
      const answer = sending(shortAddr(u.primary_wallet));
      try {
        const send = (extra) => api(`/api/admin/users/${encodeURIComponent(u.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ ...body, ...extra }),
        });
        const saved = "is_admin" in updates
          ? await window.AdminStepUp.run({
              api, send, action: "users.admin_flag", resource: { user_id: u.id }, payload: { is_admin: updates.is_admin },
              change: { what: `Admin access of ${shortAddr(u.primary_wallet)}`, before: u.is_admin ? "Yes" : "No", after: updates.is_admin ? "Yes" : "No", reason: body.reason },
            })
          : await send();
        if (!saved) return answer("Nothing was changed", true);
        answer(label + " saved");
        await loadUsers();
        focusRow("#users-table", u.id);
      } catch (err) { answer(whyNot(err), true); }
    }
    wrap.querySelector("#user-suspend")?.addEventListener("click", () => patch({ suspended: true }, "Suspension"));
    wrap.querySelector("#user-unsuspend")?.addEventListener("click", () => patch({ suspended: false }, "Reactivation"));
    wrap.querySelector("#user-promote")?.addEventListener("click", () => patch({ is_admin: true }, "Admin grant"));
    wrap.querySelector("#user-demote")?.addEventListener("click", () => patch({ is_admin: false }, "Admin revoke"));
    wrap.querySelector("#user-save")?.addEventListener("click", () => {
      const note = (noteEl.value || "").trim();
      if (!note) return toast("Enter a note first", true);
      patch({}, "Note");
    });
  }

  // -- panel: subscriptions ------------------------------------------------
  async function loadSubs() {
    const tier   = $("#subs-tier").value;
    const status = $("#subs-status").value;
    const tbody  = $("#subs-table tbody");
    tbody.innerHTML = `<tr><td colspan="8" style="color:var(--ds-muted)">Loading…</td></tr>`;
    const qs = new URLSearchParams({ limit: "100" });
    if (tier)   qs.set("tier", tier);
    if (status) qs.set("status", status);
    let body;
    try { body = await api(`/api/admin/subscriptions?${qs.toString()}`); }
    catch (e) { if (gated) return; tbody.innerHTML = `<tr><td colspan="8" style="color:var(--ds-red)">${escapeHtml(e.message)}</td></tr>`; return; }
    const rows = body.subscriptions || [];
    if (!rows.length) { tbody.innerHTML = `<tr><td colspan="8" style="color:var(--ds-muted)">No subscriptions match.</td></tr>`; return; }
    tbody.innerHTML = rows.map((s) => `
      <tr data-user-id="${escapeHtml(s.user_id)}">
        <td class="mono" title="${escapeHtml(s.primary_wallet || "")}">${escapeHtml(shortAddr(s.primary_wallet))}</td>
        <td>${escapeHtml(s.email || "—")}</td>
        <td>${pill(s.tier || "free", s.tier || "free")}</td>
        <td>${pill(s.status || "—", s.status || "—")}</td>
        <td>${escapeHtml(fmtTs(s.current_period_end))}</td>
        <td>${s.cancel_at_period_end ? "yes" : "no"}</td>
        <td class="mono">${escapeHtml(s.stripe_subscription_id || "—")}</td>
        <td><button class="ds-admin__btn" data-act="sub-actions">Manage</button></td>
      </tr>
    `).join("");
    tbody.addEventListener("click", onSubRowClick, { once: true });
  }

  function onSubRowClick(e) {
    $("#subs-table tbody").addEventListener("click", onSubRowClick, { once: true });
    const btn = e.target.closest("[data-act='sub-actions']");
    if (!btn) return;
    const tr = e.target.closest("tr[data-user-id]");
    if (!tr) return;
    const userId = tr.dataset.userId, who = $("td.mono", tr).textContent;
    openModal("Subscription actions", `
      <dl>
        <dt>User id</dt><dd class="mono">${escapeHtml(userId)}</dd>
      </dl>
      <label for="sub-tier">Override tier (manual)</label>
      <select id="sub-tier">
        <option value="">— no change —</option>
        <option value="free">free</option>
        <option value="pro">pro</option>
        <option value="plus">plus</option>
        <option value="enterprise">enterprise</option>
      </select>
      <label for="sub-refund-amount">Refund amount (in cents, leave blank for full)</label>
      <input id="sub-refund-amount" type="number" min="1" placeholder="e.g. 1500">
      ${criticalHtml("Change this subscription", "", `
        <button type="button" class="ds-admin__btn" id="sub-tier-save">Apply tier override</button>
        <button type="button" class="ds-admin__btn" id="sub-cancel-end">Cancel at period end</button>
        <button type="button" class="ds-admin__btn ds-admin__btn--danger" id="sub-refund">Refund last charge</button>
        <button type="button" class="ds-admin__btn ds-admin__btn--danger" id="sub-cancel-now">Cancel immediately</button>`)}
    `);
    const wrap = $("#admin-modal");
    async function call(method, path, body, label, reason) {
      const answer = sending(who);
      try {
        await api(path, { method, body: JSON.stringify({ ...(body || {}), reason }) });
        answer(label + " applied");
        await loadSubs();
        focusRow("#subs-table", userId);
      } catch (err) { answer(whyNot(err), true); }
    }
    // The reason first: nobody confirms a change that then does not go out.
    wrap.querySelector("#sub-cancel-end").addEventListener("click", () => {
      if (isSending()) return;
      const reason = modalReason();
      if (!reason) return;
      call("POST", `/api/admin/subscriptions/${encodeURIComponent(userId)}/cancel`, { atPeriodEnd: true }, "Period-end cancel", reason);
    });
    wrap.querySelector("#sub-cancel-now").addEventListener("click", () => {
      if (isSending()) return;
      const reason = modalReason();
      if (!reason || !confirm("Cancel this subscription IMMEDIATELY (no refund)?")) return;
      call("POST", `/api/admin/subscriptions/${encodeURIComponent(userId)}/cancel`, { atPeriodEnd: false }, "Immediate cancel", reason);
    });
    wrap.querySelector("#sub-refund").addEventListener("click", () => {
      if (isSending()) return;
      const v = wrap.querySelector("#sub-refund-amount").value.trim();
      const amountCents = v ? parseInt(v, 10) : null;
      const reason = modalReason();
      if (!reason) return;
      if (!confirm(amountCents ? `Refund ${amountCents}¢?` : "Refund the most recent charge in FULL?")) return;
      call("POST", `/api/admin/subscriptions/${encodeURIComponent(userId)}/refund`,
        amountCents ? { amountCents } : {}, "Refund", reason);
    });
    wrap.querySelector("#sub-tier-save").addEventListener("click", () => {
      if (isSending()) return;
      const t = wrap.querySelector("#sub-tier").value;
      if (!t) return toast("Pick a tier first", true);
      const reason = modalReason();
      if (!reason) return;
      call("PATCH", `/api/admin/subscriptions/${encodeURIComponent(userId)}`, { tier: t }, "Tier override", reason);
    });
  }

  // -- panel: alerts -------------------------------------------------------
  // Why a delivery stands where it does, when no error was stored with it.
  const DELIVERY_NOTE = {
    confirmed_delivered: "Staff confirmed that it arrived", confirmed_not_delivered: "Staff confirmed that it did not arrive",
    quiet_period: "Held for quiet hours", rate_limited: "Channel limit reached", no_verified_channel: "No confirmed channel",
  };
  async function loadAlerts() {
    const status = $("#alerts-status").value;
    const tbody  = $("#alerts-table tbody");
    tbody.innerHTML = `<tr><td colspan="7" style="color:var(--ds-muted)">Loading…</td></tr>`;
    const qs = new URLSearchParams({ limit: "100" });
    if (status) qs.set("status", status);
    let body;
    try { body = await api(`/api/admin/alerts/deliveries?${qs.toString()}`); }
    catch (e) { if (gated) return; tbody.innerHTML = `<tr><td colspan="7" style="color:var(--ds-red)">${escapeHtml(e.message)}</td></tr>`; return; }
    const rows = body.deliveries || [];
    if (!rows.length) { tbody.innerHTML = `<tr><td colspan="7" style="color:var(--ds-muted)">No deliveries yet.</td></tr>`; return; }
    tbody.innerHTML = rows.map((d) => `
      <tr role="row" data-id="${escapeHtml(d.id)}">
        <td role="cell" data-label="Fired">${escapeHtml(fmtTs(d.fired_at))}</td>
        <td role="cell" data-label="Wallet" class="mono">${escapeHtml(shortAddr(d.primary_wallet))}</td>
        <td role="cell" data-label="Channel">${escapeHtml(d.channel_kind || "—")}</td>
        <td role="cell" data-label="Destination">${escapeHtml(d.destination || "—")}</td>
        <td role="cell" data-label="Status">${pill(d.status, d.outcome_unknown ? "outcome unknown" : d.status)}</td>
        <td role="cell" data-label="Why" style="color:var(--ds-muted);font-size:12px">${escapeHtml(d.error_message || DELIVERY_NOTE[d.reason] || "")}</td>
        <td role="cell">${d.can_reconcile
          ? `<button class="ds-admin__btn" data-act="delivered">It arrived</button> <button class="ds-admin__btn" data-act="not_delivered">It did not arrive</button>`
          : d.can_replay ? `<button class="ds-admin__btn" data-act="replay">Replay</button>` : ""}</td>
      </tr>
    `).join("");
    tbody.addEventListener("click", onAlertRowClick, { once: true });
  }

  async function onAlertRowClick(e) {
    $("#alerts-table tbody").addEventListener("click", onAlertRowClick, { once: true });
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const tr = e.target.closest("tr[data-id]");
    if (!tr) return;
    if (btn.dataset.act !== "replay") {
      // Nobody knows whether this one arrived: record it, send nothing (#757).
      const reason = askReason(btn.dataset.act === "delivered" ? "Record that this alert arrived" : "Record that this alert did not arrive");
      if (!reason) return;
      btn.disabled = true;
      try {
        await api(`/api/admin/alerts/deliveries/${encodeURIComponent(tr.dataset.id)}/reconcile`,
          { method: "POST", body: JSON.stringify({ outcome: btn.dataset.act, reason }) });
        toast("Outcome recorded");
        loadAlerts();
      } catch (err) { toast(err.message, true); btn.disabled = false; }
      return;
    }
    if (!confirm("Re-send this delivery now?")) return;
    btn.disabled = true; btn.textContent = "Sending…";
    try {
      const r = await api(`/api/admin/alerts/deliveries/${encodeURIComponent(tr.dataset.id)}/replay`,
        { method: "POST" });
      toast(r.success ? "Replayed (sent)" : "Replay attempted: " + (r.error || "failed"), !r.success);
      loadAlerts();
    } catch (err) { toast(err.message, true); btn.disabled = false; btn.textContent = "Replay"; }
  }

  // -- panel: leads --------------------------------------------------------
  async function loadLeads() {
    const q = $("#leads-q").value.trim();
    const opted = $("#leads-opted").value;
    const tbody = $("#leads-table tbody");
    tbody.innerHTML = `<tr><td colspan="7" style="color:var(--ds-muted)">Loading…</td></tr>`;
    const qs = new URLSearchParams({ limit: "100" });
    if (q) qs.set("q", q);
    if (opted) qs.set("optedOut", opted);
    let body;
    try { body = await api(`/api/admin/leads?${qs.toString()}`); }
    catch (e) { if (gated) return; tbody.innerHTML = `<tr><td colspan="7" style="color:var(--ds-red)">${escapeHtml(e.message)}</td></tr>`; return; }
    const rows = body.leads || [];
    if (!rows.length) { tbody.innerHTML = `<tr><td colspan="7" style="color:var(--ds-muted)">No leads match.</td></tr>`; return; }
    tbody.innerHTML = rows.map((l) => `
      <tr data-email="${escapeHtml(l.email)}">
        <td>${escapeHtml(l.email)}</td>
        <td>${escapeHtml(l.source || "")}</td>
        <td>${escapeHtml(fmtTs(l.last_seen_at))}</td>
        <td>${escapeHtml(String(l.sessions_count || 0))}</td>
        <td>${escapeHtml(l.last_risk_profile || "—")}</td>
        <td>${l.marketing_opt_out ? pill("canceled", "opted out") : pill("active", "subscribed")}</td>
        <td>
          <button class="ds-admin__btn" data-act="${l.marketing_opt_out ? "lead-resubscribe" : "lead-optout"}">
            ${l.marketing_opt_out ? "Re-subscribe" : "Opt out"}
          </button>
          <button class="ds-admin__btn ds-admin__btn--danger" data-act="lead-delete">Delete</button>
        </td>
      </tr>
    `).join("");
    tbody.addEventListener("click", onLeadRowClick, { once: true });
  }

  async function onLeadRowClick(e) {
    $("#leads-table tbody").addEventListener("click", onLeadRowClick, { once: true });
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const tr = e.target.closest("tr[data-email]");
    if (!tr) return;
    const email = tr.dataset.email;
    const act = btn.dataset.act;
    try {
      if (act === "lead-delete") {
        if (!confirm(`Permanently delete lead ${email}? This is a DSAR-style erase.`)) return;
        const reason = askReason("Lead erase");
        if (!reason) return;
        await api(`/api/admin/leads/${encodeURIComponent(email)}`, { method: "DELETE", body: JSON.stringify({ reason }) });
        toast("Lead deleted");
      } else {
        const optOut = act === "lead-optout";
        await api(`/api/admin/leads/${encodeURIComponent(email)}`, {
          method: "PATCH", body: JSON.stringify({ optOut }),
        });
        toast(optOut ? "Opted out" : "Re-subscribed");
      }
      loadLeads();
    } catch (err) { toast(err.message, true); }
  }

  // -- panel: retention ----------------------------------------------------
  async function runRetention() {
    if (!confirm("Run retention prune now? Deletes intel_events beyond the retention window, and health_scores older than the longest score history a plan sells.")) return;
    const reason = askReason("Retention prune");
    if (!reason) return;
    const btn = $("#retention-run");
    const out = $("#retention-output");
    btn.disabled = true; btn.textContent = "Running…";
    try {
      const r = await api("/api/admin/retention/run", { method: "POST", body: JSON.stringify({ reason }) });
      out.hidden = false;
      out.textContent = JSON.stringify(r.summary, null, 2);
      toast(r.success ? "Prune complete" : "Prune reported errors (see output)", !r.success);
    } catch (err) {
      out.hidden = false;
      out.textContent = "Error: " + err.message;
      toast(err.message, true);
    } finally {
      btn.disabled = false; btn.textContent = "Run prune now";
    }
  }

  // -- panel: audit --------------------------------------------------------
  async function loadAudit() {
    const action = $("#audit-action").value.trim();
    const target = $("#audit-target").value.trim();
    const tbody  = $("#audit-table tbody");
    tbody.innerHTML = `<tr><td colspan="7" style="color:var(--ds-muted)">Loading…</td></tr>`;
    const qs = new URLSearchParams({ limit: "100" });
    if (action) qs.set("action", action);
    if (target) qs.set("target", target);
    let body;
    try { body = await api(`/api/admin/audit?${qs.toString()}`); }
    catch (e) { if (gated) return; tbody.innerHTML = `<tr><td colspan="6" style="color:var(--ds-red)">${escapeHtml(e.message)}</td></tr>`; return; }
    const rows = body.entries || [];
    if (!rows.length) { tbody.innerHTML = `<tr><td colspan="6" style="color:var(--ds-muted)">No audit entries match.</td></tr>`; return; }
    tbody.innerHTML = rows.map((r) => `
      <tr>
        <td>${escapeHtml(fmtTs(r.created_at))}</td>
        <td class="mono" title="${escapeHtml(r.actor_id)}">${escapeHtml(shortAddr(r.actor_wallet))}</td>
        <td>${escapeHtml(r.action)}</td>
        <td class="mono">${escapeHtml(r.target_type || "")}<br><small>${escapeHtml(r.target_id || "")}</small></td>
        <td><pre style="margin:0;font-size:12px;max-width:280px;white-space:pre-wrap;color:var(--ds-muted)">${escapeHtml(r.before_json || "")}</pre></td>
        <td><pre style="margin:0;font-size:12px;max-width:280px;white-space:pre-wrap">${escapeHtml(r.after_json || "")}</pre></td>
        <td>${r.recorded
          ? `${escapeHtml(r.reason || "—")}<br><small>${escapeHtml(r.outcome || "")} · ${escapeHtml(r.criticality || "")} · ${escapeHtml(r.scope_env || "")}</small>`
          : `<small style="color:var(--ds-muted)">not recorded</small>`}</td>
      </tr>
    `).join("");
  }

  // -- modal helpers -------------------------------------------------------
  let opened = 0;    // counts dialogs, so that a late answer knows its own
  let onItsWay = 0;  // the dialog whose change has no answer yet, or 0
  function openModal(title, html) {
    opened++;
    $("#modal-title").textContent = title;
    clearModal();
    $("#modal-body").innerHTML = html;
    if (!$("#admin-modal").open) $("#admin-modal").showModal();
    $("#modal-title").focus();
  }
  function clearModal() {
    $("#modal-body").innerHTML = "";
    modalSays("");
  }
  function closeModal() {
    const modal = $("#admin-modal");
    if (modal.open) modal.close();
    clearModal();
  }

  function modalSays(text, waiting) {
    $("#modal-msg").textContent = text;
    $("#modal-msg").classList.toggle("is-waiting", !!waiting);
  }

  // One change at a time: a second refund would be paid out as well. Asked
  // before any question, so nobody confirms a change that then does not go out.
  function isSending() {
    if (onItsWay && onItsWay !== opened) modalSays("The change you made before this one has no answer yet. Wait a moment, then try again.", true);
    return !!onItsWay;
  }
  // Call it when a change goes out. It gives back the function for its answer,
  // which is said in this dialog, or by the account's name when that is closed.
  function sending(who) {
    const mine = onItsWay = opened;
    const buttons = $$("#modal-body button");
    buttons.forEach((b) => b.setAttribute("aria-disabled", "true"));
    modalSays("Sending…", true);
    return (text, isError) => {
      onItsWay = 0;
      buttons.forEach((b) => b.removeAttribute("aria-disabled"));
      const here = mine === opened && $("#admin-modal").open;
      if ($("#modal-msg").classList.contains("is-waiting")) modalSays("");
      if (here && !isError) closeModal();
      toast(here ? text : who + ": " + text, isError);
    };
  }

  // The changes that need a reason, apart from everything else in the dialog.
  function criticalHtml(legend, hint, buttons) {
    return `<fieldset class="ds-admin__critical">
        <legend>${legend}</legend>
        <p>Your reason is kept in the audit log.${hint ? " " + hint : ""}</p>
        <label for="modal-reason">Reason (required)</label>
        <p class="ds-admin__field-error" id="modal-reason-error" role="alert"></p>
        <input id="modal-reason" type="text" required autocomplete="off" aria-describedby="modal-reason-error">
        <div class="row">${buttons}</div>
      </fieldset>`;
  }
  // The typed reason, or "" after saying at the field that it is missing.
  function modalReason() {
    const el = $("#modal-reason"), reason = el.value.trim();
    modalSays("");
    $("#modal-reason-error").textContent = reason ? "" : "Enter a reason. Nothing was changed.";
    if (reason) el.removeAttribute("aria-invalid");
    else { el.setAttribute("aria-invalid", "true"); el.focus(); }
    return reason;
  }

  // Why a change made in a dialog did not go through, in words. A refusal
  // changed nothing; a server failure or no answer may have come after the change.
  const REFUSED = {
    user_not_found: "This account no longer exists.",
    cannot_self_demote: "You cannot remove your own admin access.",
    subscription_not_found: "This account has no subscription.",
    no_stripe_subscription: "This subscription is not billed through Stripe, so there is nothing to cancel there.",
    no_stripe_customer: "This account has no Stripe customer, so there is nothing to refund.",
    no_refundable_charge_found: "No charge was found that can be refunded.",
    invalid_amount_cents: "Enter the amount in whole cents, 1 or more.",
    stripe_not_configured: "Billing is not set up on this server.",
  };
  function whyNot(err) {
    const code = (err.body && err.body.error) || "";
    console.warn("[admin] change not saved:", err.status || "no answer", code);
    if (window.AdminStepUp?.isStepUpError(err.body)) return err.message;   // already in words
    if (err.said) return /nothing was changed/i.test(err.said) ? err.said : err.said + " Nothing was changed.";   // names the way on (#238, #239)
    if (Object.hasOwn(REFUSED, code)) return REFUSED[code] + " Nothing was changed.";
    // Stripe's own status is passed on, so there a 4xx is not proof of "nothing changed".
    if (err.status >= 400 && err.status < 500 && !code.startsWith("stripe_")) return "The server refused this change. Nothing was changed.";
    return (err.status ? "The server failed." : "No answer.") + " Reload to see whether it was saved.";
  }

  // The button that opened a dialog is gone once its table is read again: the
  // same account's button takes the focus, unless it is somewhere else by now.
  function focusRow(table, userId) {
    if (gated || (document.activeElement && document.activeElement !== document.body)) return;
    const row = $$(table + " tr[data-user-id]").find((tr) => tr.dataset.userId === userId);
    (row ? $("button", row) : $("#admin-main")).focus();
  }

  // -- panel: health -------------------------------------------------------
  function healthPill(status) {
    const map = {
      ok: ["#2bd4a4", "OK"],
      idle: ["#9ca3af", "IDLE"],
      degraded: ["#facc15", "DEGRADED"],
      failing: ["#ff5d6c", "FAILING"],
      not_configured: ["#ff5d6c", "NOT CONFIGURED"],
    };
    const [color, label] = map[status] || ["#9ca3af", String(status).toUpperCase()];
    return '<span class="ds-admin__pill" style="color:' + color +
      ';border-color:' + color + '33;background:' + color + '14">' + label + "</span>";
  }

  // Per-job queue state from /api/admin/health job_queues (#148). One row per
  // scheduled job; the state names the case (not firing, failing, lagging…).
  const JOB_STATE = {
    healthy: ["#2bd4a4", "HEALTHY"], idle: ["#9ca3af", "IDLE"], unknown: ["#9ca3af", "NO RUNS YET"],
    capped: ["#facc15", "CAPPED"], lagging: ["#facc15", "LAGGING"], stalled: ["#ff5d6c", "STALLED"],
    failing: ["#ff5d6c", "FAILING"], not_firing: ["#ff5d6c", "NOT FIRING"],
  };
  function fmtAge(ms) {
    if (ms == null || !isFinite(ms)) return "—";
    const m = Math.round(ms / 60000);
    return m < 60 ? m + " min" : m < 2880 ? Math.round(m / 60) + " h" : Math.round(m / 1440) + " d";
  }
  function optCount(v) { return v == null || !isFinite(Number(v)) ? "—" : String(Number(v)); }
  // Expected runs of the last 24 h (#753). The slot still open is not counted.
  // No slot data (off, or not recorded) is a dash, never "none missed".
  function slotCell(slots) {
    const c = slots && slots.counts;
    if (!c) return "—";
    const n = (k) => Number(c[k]) || 0;
    const ended = n("satisfied") + n("skipped") + n("running") + n("failed") + n("missing");
    return ended ? n("missing") + " / " + n("failed") + " of " + ended : "—";
  }
  function jobQueuesHtml(rows) {
    if (!Array.isArray(rows) || !rows.length) {
      return '<h3>Job queues</h3><p>Queue state is unavailable (job tables not migrated).</p>';
    }
    let out = '<h3>Job queues</h3><div class="ds-admin__table-wrap"><table class="ds-admin__table" id="job-queues-table">' +
      "<thead><tr><th>Job</th><th>State</th><th>Due</th><th>Oldest due</th><th>In progress</th><th>Parked</th>" +
      '<th title="Due items never attempted: not started yet, not given up">Never started</th>' +
      '<th title="Failed, waiting for a scheduled retry">Retrying</th>' +
      "<th>Last run</th><th>Last success</th><th>Recent runs</th>" +
      '<th title="Expected runs of the last 24 hours that never happened, or ran without success">Missed / failed slots</th></tr></thead><tbody>';
    rows.forEach((q) => {
      const [color, label] = JOB_STATE[q.state] || ["#9ca3af", String(q.state || "unknown").toUpperCase()];
      const recent = (q.recent_runs || []).map((r) => escapeHtml(r.status)).join(" · ") || "—";
      out += '<tr data-job="' + escapeHtml(q.job) + '"><td>' + escapeHtml(q.job) + "</td>" +
        '<td><span class="ds-admin__pill" style="color:' + color + ";border-color:" + color + "33;background:" + color + '14">' +
          escapeHtml(label) + "</span></td>" +
        "<td>" + (q.available === false ? "—" : Number(q.depth || 0)) + "</td>" +
        "<td>" + fmtAge(q.oldest_due_age_ms) + "</td>" +
        "<td>" + Number(q.in_progress || 0) + "</td><td>" + Number(q.parked || 0) + "</td>" +
        // Absent from an older API response → "—", never a made-up 0 (S07-N45).
        "<td>" + optCount(q.never_attempted) + "</td><td>" + optCount(q.retrying) + "</td>" +
        "<td>" + fmtTs(q.last_invocation_at) + "</td><td>" + fmtTs(q.last_success_at) + "</td>" +
        "<td>" + recent + "</td><td>" + slotCell(q.slots) + "</td></tr>";
    });
    return out + "</tbody></table></div>";
  }

  function feedMonitorHtml(m) {
    const heading = '<h3 id="feed-monitor-title">Source monitor</h3>';
    if (!m) return heading + "<p>Source monitor state is unavailable.</p>";
    const rows = Array.isArray(m.sources) ? m.sources : [];
    const lead = "<p>The source monitor is " + (m.enabled ? "on" : "off") + ". " +
      (m.last_run_at ? "Last result " + escapeHtml(m.last_run_at) + "." : "It has no stored results.") + "</p>";
    if (!rows.length) return heading + lead + "<p>No source is monitored yet.</p>";
    return heading + lead + '<div class="ds-admin__table-wrap" role="region" tabindex="0" aria-labelledby="feed-monitor-title">' + window.DefiTable.html({
      id: "feed-monitor",
      className: "ds-admin__table",
      caption: { title: "Source monitor" },
      complete: true,
      columns: [
        { key: "source", label: "Source", rowHeader: true },
        { key: "state", label: "State" },
        { key: "why", label: "Why" },
      ],
      rows: rows.map((r) => ({ source: r.source_id, state: r.state || "unknown", why: (r.reasons || []).join(", ") || "—" })),
    }) + "</div>";
  }

  function reviewQueueHtml(queue) {
    const heading = '<h3 id="review-queue-title">Research review queue</h3>';
    if (!queue) return heading + '<p>Review queue metrics are unavailable.</p>';
    const states = ["open", "claimed", "resolved", "dismissed", "overdue"];
    const rows = Object.entries(queue).map(([type, metrics]) => ({
      type: type.replace(/_/g, " "),
      open: optCount(metrics.open),
      claimed: optCount(metrics.claimed),
      resolved: optCount(metrics.resolved),
      dismissed: optCount(metrics.dismissed),
      overdue: optCount(metrics.overdue),
      age: fmtAge(metrics.oldest_active_age_ms),
    }));
    const table = window.DefiTable.html({
      id: "review-queue-metrics",
      className: "ds-admin__table",
      caption: { title: "Research review queue" },
      complete: true,
      columns: [
        { key: "type", label: "Type", rowHeader: true },
        { key: "open", label: "Open" },
        { key: "claimed", label: "Claimed" },
        { key: "resolved", label: "Resolved" },
        { key: "dismissed", label: "Dismissed" },
        { key: "overdue", label: "Overdue" },
        { key: "age", label: "Oldest active item" },
      ],
      rows,
    });
    return heading + '<div class="ds-admin__table-wrap" role="region" tabindex="0" aria-labelledby="review-queue-title">' + table + "</div>";
  }

  async function loadHealth() {
    const body = document.getElementById("health-body");
    if (!body) return;
    body.innerHTML = "<p>Loading…</p>";
    let h;
    try {
      const r = await api("/api/admin/health");
      h = r && r.success ? r : null;
    } catch (_) { h = null; }
    if (gated) return;
    if (!h) { body.innerHTML = "<p>Could not load health.</p>"; return; }

    let out = "";
    if (h.warnings && h.warnings.length) {
      out += '<div class="ds-admin__warns"><h3>Needs attention</h3><ul>' +
        h.warnings.map((w) => "<li>" + escapeHtml(w) + "</li>").join("") + "</ul></div>";
    } else {
      out += '<div class="ds-admin__warns ds-admin__warns--ok">Nothing needs attention.</div>';
    }

    out += "<h3>Delivery channels</h3><div class=\"ds-admin__table-wrap\">" +
      '<table class="ds-admin__table"><thead><tr>' +
      "<th>Channel</th><th>Status</th><th>Detail</th><th>Sent 7d</th><th>Failed 7d</th>" +
      "</tr></thead><tbody>";
    (h.channels || []).forEach((c) => {
      out += "<tr><td>" + escapeHtml(c.channel) + "</td><td>" + healthPill(c.status) + "</td><td>" +
        escapeHtml(c.detail) + "</td><td>" + (c.last_7d ? c.last_7d.sent : "—") + "</td><td>" + (c.last_7d ? c.last_7d.failed : "—") + "</td></tr>";
    });
    out += "</tbody></table></div>";

    const s2 = h.sanctions || {};
    out += "<h3>Sanctions screening</h3><div class=\"ds-admin__table-wrap\">" +
      '<table class="ds-admin__table"><tbody>' +
      "<tr><th>Enforcing</th><td>" + (s2.enforcing ? "yes" : "no") + "</td></tr>" +
      "<tr><th>Seed addresses</th><td>" + (s2.seed_count || 0) + "</td></tr>" +
      "<tr><th>Overlay addresses</th><td>" + (s2.overlay_count || 0) +
        (s2.seed_only ? " <em>(seed list only)</em>" : "") + "</td></tr>" +
      "<tr><th>Feed</th><td>" + (s2.feed_configured ? escapeHtml(s2.feed_source || "configured") : "not configured") + "</td></tr>" +
      "<tr><th>Last refresh</th><td>" +
        (s2.updated_at ? escapeHtml(new Date(s2.updated_at).toUTCString()) : "—") +
        (s2.stale ? ' <span style="color:#ff5d6c">stale</span>' : "") + "</td></tr>" +
      "</tbody></table></div>";

    const j = h.jobs || {};
    out += "<h3>Scheduled jobs</h3><div class=\"ds-admin__table-wrap\">" +
      '<table class="ds-admin__table"><tbody>' +
      "<tr><th>Scores computed (24h)</th><td>" + (j.scores_last_24h ?? "—") + "</td></tr>" +
      "<tr><th>Active alert rules</th><td>" + (j.active_alert_rules ?? "—") + "</td></tr>" +
      "<tr><th>Deliveries (24h)</th><td>" + (j.deliveries_last_24h ?? "—") + "</td></tr>" +
      "</tbody></table></div>";

    out += jobQueuesHtml(h.job_queues);
    out += feedMonitorHtml(h.feed_monitor);
    out += reviewQueueHtml(h.review_queue);

    body.innerHTML = out;
  }

  const TAB_LOADERS = {
    users: loadUsers,
    subscriptions: loadSubs,
    alerts: loadAlerts,
    leads: loadLeads,
    retention: () => {},
    audit: loadAudit,
    health: loadHealth,
    identity: () => loadIdentity(),
  };

  // -- go ------------------------------------------------------------------
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
  } else {
    bootstrap();
  }
})();
