/* DeFi Scoring – report-issue.js
 *
 * In-app feedback form. POSTs to the unified Worker's /api/report-issue
 * endpoint, which files a public GitHub issue with a server-side token. The
 * browser never sees the token.
 *
 * Form contract (rendered by dashboard/report.html):
 *   #report-issue-form
 *   #issue-title, #issue-description   data-limit, with an -error and a -count
 *   #issue-type        (select: bug | feature | feedback)
 *   #issue-page        (checkbox: add the page the reader came from)
 *   #report-button     (submit)
 *   #report-failed     (alert)   #report-result (status)
 *   #report-mail       (template, only when the site has a support address)
 *
 * Every failure is told in words here: what happened, whether the report was
 * filed, and what to do. The server's own code goes to the console only.
 *
 * Server URL is taken from window.DEFI_RISK_WORKER_URL — the same
 * unified Worker that already serves /api/profile, /api/votes, etc.
 */
(function () {
  const KEPT = "Your text is still in the form.";
  const $ = (id) => document.getElementById(id);
  let busy = false;

  function workerUrl() {
    const base = (window.DEFI_RISK_WORKER_URL || "").replace(/\/+$/, "");
    return base ? base + "/api/report-issue" : "/api/report-issue";
  }

  // The page the reader came from, as a path: no query string or fragment, and
  // nothing at all when the path itself holds an address, because the issue is
  // public and the page promises that no wallet is sent.
  function cameFrom() {
    let u;
    try { u = new URL(document.referrer); } catch (_) { return ""; }
    if (u.origin !== window.location.origin || u.pathname === window.location.pathname) return "";
    return /0x[0-9a-f]{40}/i.test(u.pathname) ? "" : u.pathname;
  }

  // -- how long the text is ------------------------------------------------
  // The fields have no maxlength: a browser cuts longer pasted text without a
  // word. The length counted is the one the server measures.
  const size = (el) => el.value.trim().length;
  const limit = (el) => Number(el.dataset.limit);
  const n = (v) => v.toLocaleString("en-US");
  const chars = (v) => n(v) + (v === 1 ? " character" : " characters");

  function count(el) {
    const left = limit(el) - size(el), out = $(el.id + "-count");
    const state = left < 0 ? "over" : left <= limit(el) / 10 ? "near" : "";
    out.textContent = left < 0 ? chars(-left) + " too long" : n(size(el)) + " of " + chars(limit(el));
    out.toggleAttribute("data-near", state === "near");
    out.toggleAttribute("data-over", state === "over");
    // Said when it changes, not at every key.
    if (state !== (el.dataset.said || "")) {
      const name = el.id === "issue-title" ? "Title" : "Description";
      $("issue-count-said").textContent =
        state === "over" ? name + ": " + out.textContent + "." : state === "near" ? name + ": " + chars(left) + " left." : "";
      el.dataset.said = state;
    }
  }

  // -- messages ------------------------------------------------------------
  function fieldError(el, text) {
    $(el.id + "-error").textContent = text;
    if (text) el.setAttribute("aria-invalid", "true"); else el.removeAttribute("aria-invalid");
  }

  function clearResult() {
    $("report-failed").textContent = "";
    $("report-result").textContent = "";
    $("report-result").removeAttribute("data-done");
  }

  function failed(text, mail) {
    clearResult();
    const box = $("report-failed"), address = $("report-mail");
    box.textContent = text;
    if (mail && address) box.append(" ", address.content.cloneNode(true));
    box.scrollIntoView({ block: "nearest" });
  }

  // Retry-After in words. Without one (or when the browser may not read it)
  // no time is named.
  function wait(seconds) {
    if (!(seconds > 0)) return "Try again later.";
    if (seconds <= 90) return "Try again in about a minute.";
    const min = Math.round(seconds / 60);
    if (min < 55) return "Try again in about " + min + " minutes.";
    const h = Math.round(seconds / 3600) || 1;
    return h === 1 ? "Try again in about an hour." : "Try again in about " + h + " hours.";
  }

  function tooLong(el) {
    return "This is " + chars(size(el) - limit(el)) + " too long. The most is " + n(limit(el)) + ".";
  }

  /** The first field that cannot be sent, told at the field and given the focus. */
  function invalid(titleEl, descEl) {
    let first = null;
    [[titleEl, "Enter a title."], [descEl, "Enter a description."]].forEach(([el, missing]) => {
      const text = !size(el) ? missing : size(el) > limit(el) ? tooLong(el) : "";
      fieldError(el, text);
      if (text && !first) first = el;
    });
    if (first) first.focus();
    return !!first;
  }

  function filed(data) {
    clearResult();
    const box = $("report-result"), strong = document.createElement("strong");
    const url = /^https:\/\/github\.com\//.test(String(data.issueUrl)) ? String(data.issueUrl) : "";
    strong.textContent = "Thank you. Your report is filed" + (Number(data.issueNumber) ? " as number " + Number(data.issueNumber) : "") + ".";
    box.append(strong, " It is public. ");
    if (url) {
      const a = document.createElement("a");
      a.href = url; a.target = "_blank"; a.rel = "noopener";
      a.textContent = "View it on GitHub";
      box.append(a);
    }
    box.setAttribute("data-done", "");
    box.scrollIntoView({ block: "nearest" });
  }

  function refused(res, data, titleEl, descEl) {
    const code = data && data.error;
    console.warn("[report-issue] not filed:", res.status, code || "no usable answer");
    if (res.status === 400 && (code === "title_too_long" || code === "body_too_long" || code === "title_and_body_required")) {
      const el = code === "title_too_long" || (code === "title_and_body_required" && !size(titleEl)) ? titleEl : descEl;
      clearResult();
      fieldError(el, code === "title_and_body_required" ? "This is needed." : "This is too long. Shorten it, then submit again.");
      el.focus();
      return;
    }
    if (res.status === 429) {
      return failed("Too many reports were sent in a short time, so this one was not filed. " + KEPT + " " + wait(Number(res.headers.get("retry-after"))));
    }
    // GitHub refused it, or this site is not set up to file reports now.
    if (data && ((res.status === 502 && code === "github_error" && !(data.status >= 500)) || res.status === 503)) {
      return failed("Reports cannot be filed at the moment, and this one was not. " + KEPT + " Keep a copy and try again later.", true);
    }
    if (res.status >= 400 && res.status < 500) {
      return failed("Your report was not accepted, so it was not filed. " + KEPT +
        " If it names a wallet address, take that out and try again. Otherwise copy your text, reload the page and try again.", true);
    }
    unknown();
  }

  // No answer, or none that says what happened: the report may exist.
  function unknown() {
    failed("We got no clear answer, so we don't know whether your report was filed. " + KEPT +
      " Check your connection and try again. If it was filed the first time, it will be there twice.", true);
  }

  async function submit(ev) {
    if (ev) ev.preventDefault();
    const titleEl = $("issue-title"), descEl = $("issue-description"), typeEl = $("issue-type"), button = $("report-button");
    if (busy) return;
    clearResult();
    if (invalid(titleEl, descEl)) return;

    const type = typeEl.value || "bug";
    const labels = ["user-report"];
    if (type === "bug")      labels.push("bug");
    if (type === "feature")  labels.push("enhancement");
    if (type === "feedback") labels.push("feedback");

    // aria-disabled, not disabled: the button keeps the focus while it works.
    busy = true;
    button.setAttribute("aria-disabled", "true");
    const originalLabel = button.textContent;
    button.textContent = "Submitting…";
    $("report-result").textContent = "Sending your report…";

    try {
      const res = await fetch(workerUrl(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: titleEl.value.trim(),
          body: descEl.value.trim(),
          labels: labels,
          // Path only: the issue is public, so no wallet, User-Agent or query
          // string is sent (owner decision 2026-12-17, #541).
          page: $("issue-page").checked ? cameFrom() : "",
        }),
      });
      let data = null;
      try { data = await res.json(); } catch (_) { /* non-JSON */ }

      if (res.ok && data && data.success) {
        filed(data);
        $("report-issue-form").reset();
        [titleEl, descEl].forEach(count);
      } else if (res.ok) {
        unknown();
      } else {
        refused(res, data, titleEl, descEl);
      }
    } catch (e) {
      console.warn("[report-issue] no answer:", e);
      unknown();
    } finally {
      busy = false;
      button.removeAttribute("aria-disabled");
      button.textContent = originalLabel;
    }
  }

  function init() {
    const form = $("report-issue-form");
    if (!form) return;
    form.addEventListener("submit", submit);
    [$("issue-title"), $("issue-description")].forEach((el) => {
      count(el);
      el.addEventListener("input", () => { count(el); fieldError(el, ""); });
    });
    const page = cameFrom();
    $("issue-page-path").textContent = page;
    $("issue-page-row").hidden = !page;
    $("issue-page-unknown").hidden = !!page;
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  // Public alias for any inline onclick or footer link that wants to scroll
  // to + focus the form.
  window.openReportIssue = function () {
    const t = $("issue-title");
    if (t) { t.focus(); t.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" }); return; }
    window.location.href = "/dashboard/report-issue/";
  };
})();
