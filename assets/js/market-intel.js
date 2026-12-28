// dashboard/market-intel.html: reads the daily totals with the token typed on the page.
(function () {
  var TOKEN_KEY = "defi:intel:admin_token";
  var tokenEl   = document.getElementById("intel-admin-token");
  var windowEl  = document.getElementById("intel-window");
  var statusEl  = document.getElementById("intel-status");
  var refreshEl = document.getElementById("intel-refresh");
  var exportEl  = document.getElementById("intel-export");

  try { tokenEl.value = sessionStorage.getItem(TOKEN_KEY) || ""; } catch (_) {}

  function workerUrl(path) {
    var base = (window.DEFI_RISK_WORKER_URL || "").replace(/\/+$/, "");
    return (base || "") + path;
  }
  function setStatus(msg, kind) {
    statusEl.style.color = kind === "error" ? "var(--defi-danger)" : "var(--defi-text-dim)";
    statusEl.textContent = msg || "";
  }
  function token() {
    var t = (tokenEl.value || "").trim();
    if (t) { try { sessionStorage.setItem(TOKEN_KEY, t); } catch (_) {} }
    return t;
  }

  function fmtInt(n) { return (n == null ? "—" : Number(n).toLocaleString()); }
  function fmtPct(n) { return (n == null ? "—" : (Number(n).toFixed(1) + "%")); }

  async function load() {
    var t = token();
    if (!t) { setStatus("Enter your ADMIN_TOKEN first.", "error"); return; }
    setStatus("Loading…");
    try {
      var res = await fetch(workerUrl("/api/intel/summary?days=" + encodeURIComponent(windowEl.value)), {
        headers: { "Authorization": "Bearer " + t },
      });
      var data = null;
      try { data = await res.json(); } catch (_) {}
      if (res.status === 401) { setStatus("Unauthorized — check the token.", "error"); return; }
      if (res.status === 503) { setStatus((data && data.error) || "Backend not configured.", "error"); return; }
      if (!res.ok || !data || !data.success) { setStatus("Error: " + (data && data.error ? data.error : "HTTP " + res.status), "error"); return; }

      render(data);
      var n = data.totals.total_events || 0;
      setStatus(n
        ? ("Loaded " + fmtInt(n) + " events from the last " + data.window_days + " days.")
        : "No events recorded yet for this window.");
    } catch (e) {
      setStatus("Network error: " + (e.message || e), "error");
    }
  }

  function render(data) {
    document.getElementById("intel-cards-section").hidden = false;
    document.getElementById("intel-breakdown-section").hidden = false;
    document.getElementById("intel-daily-section").hidden = false;

    var t = data.totals;
    document.getElementById("intel-stat-events").textContent  = fmtInt(t.total_events);
    document.getElementById("intel-stat-wallets").textContent = fmtInt(t.unique_wallets);
    document.getElementById("intel-stat-avg").textContent     = (t.avg_defi_score == null ? "—" : t.avg_defi_score);
    document.getElementById("intel-stat-agg").textContent     = fmtPct(t.aggressive_percent);

    var byType = data.by_event_type || {};
    var typeBody = document.querySelector("#intel-by-type tbody");
    typeBody.innerHTML = "";
    ["score_render", "profiler_run", "approvals_scan"].forEach(function (k) {
      var tr = document.createElement("tr");
      tr.innerHTML = "<td>" + k + "</td><td style='text-align:right'>" + fmtInt(byType[k] || 0) + "</td>";
      typeBody.appendChild(tr);
    });

    var pc = t.profile_counts || {};
    var profBody = document.querySelector("#intel-by-profile tbody");
    profBody.innerHTML = "";
    ["Conservative", "Balanced", "Aggressive", "Degen", "Moderate"].forEach(function (k) {
      var tr = document.createElement("tr");
      tr.innerHTML = "<td>" + k + "</td><td style='text-align:right'>" + fmtInt(pc[k] || 0) + "</td>";
      profBody.appendChild(tr);
    });

    var dailyBody = document.querySelector("#intel-daily tbody");
    dailyBody.innerHTML = "";
    (data.daily || []).forEach(function (r) {
      var avg = r.score_count ? Math.round(r.score_sum / r.score_count) : "—";
      var tr  = document.createElement("tr");
      tr.innerHTML =
        "<td>" + r.date + "</td>" +
        "<td>" + r.chain + "</td>" +
        "<td style='text-align:right'>" + fmtInt(r.total_events) + "</td>" +
        "<td style='text-align:right'>" + fmtInt(r.unique_wallets) + "</td>" +
        "<td style='text-align:right'>" + avg + "</td>" +
        "<td style='text-align:right'>" + fmtInt(r.aggressive_count) + "</td>" +
        "<td style='text-align:right'>" + fmtInt(r.moderate_count) + "</td>" +
        "<td style='text-align:right'>" + fmtInt(r.conservative_count) + "</td>" +
        "<td style='text-align:right'>" + fmtInt(r.unlimited_approvals_count) + "</td>";
      dailyBody.appendChild(tr);
    });
    if (!(data.daily || []).length) {
      var tr = document.createElement("tr");
      tr.innerHTML = "<td colspan='9' style='text-align:center;color:var(--defi-text-dim);padding:18px'>No daily aggregates in this window.</td>";
      dailyBody.appendChild(tr);
    }
  }

  function exportCsv() {
    var t = token();
    if (!t) { setStatus("Enter your ADMIN_TOKEN first.", "error"); return; }
    var url = workerUrl("/api/intel/export?days=" + encodeURIComponent(windowEl.value));
    setStatus("Requesting CSV…");
    fetch(url, { headers: { "Authorization": "Bearer " + t } })
      .then(function (r) {
        if (r.status === 401) throw new Error("Unauthorized");
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.blob();
      })
      .then(function (blob) {
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "defiscoring-intel-" + new Date().toISOString().slice(0, 10) + ".csv";
        document.body.appendChild(a); a.click(); a.remove();
        setStatus("CSV downloaded.");
      })
      .catch(function (e) { setStatus("Export failed: " + (e.message || e), "error"); });
  }

  refreshEl.addEventListener("click", load);
  exportEl.addEventListener("click", exportCsv);
  // Auto-load if a token is already cached this tab.
  if (tokenEl.value) load();
})();
