/* DeFi Scoring – community-votes.js
 *
 * Renders the "Verified by DeFi Scoring community" social-proof widget.
 * Auto-targets every <div data-defi-votes="<protocol-slug>"> element.
 *
 * Backend:
 *   GET    {WORKER_URL}/api/votes/:slug?wallet=0x..   -> aggregate + caller's vote
 *   POST   {WORKER_URL}/api/votes/:slug { wallet, vote, comment? }
 *   DELETE {WORKER_URL}/api/votes/:slug?wallet=0x..   -> retract
 *
 * Quorum / verified rule lives in the Worker (currently total ≥ 25 AND
 * up/total ≥ 0.70). The widget renders a "Verified" badge when the
 * Worker reports `verified: true`.
 *
 * The voting wallet is the one the page describes (DefiWallet.pageWallet():
 * the signed-in account's, else a browser wallet connected in this visit). The
 * counts are read once that is known, so your own vote is there from the start.
 */
(function () {
  if (window.__defiVotesInit) return;
  window.__defiVotesInit = true;

  const STYLE_ID = "defi-votes-style";
  const CSS = `
    .defi-votes{border:1px solid var(--defi-border,rgba(148,163,184,.25));border-radius:12px;padding:14px 16px;background:var(--defi-card-bg,rgba(15,23,42,.4));color:var(--defi-text,#e6ebff);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:13px;line-height:1.45;display:flex;flex-direction:column;gap:10px}
    .defi-votes__head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
    .defi-votes__title{font-weight:700;font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--defi-text-dim,#94a3b8);margin:0}
    .defi-votes__name{font-weight:700;font-size:15px;color:var(--defi-text,#e6ebff);margin:0;line-height:1.2}
    .defi-votes__cat{font-size:12px;color:var(--defi-text-dim,#94a3b8);text-transform:uppercase;letter-spacing:.06em;margin-top:2px}
    .defi-votes__heading{display:flex;flex-direction:column;gap:2px;min-width:min-content;flex:1 1 140px}
    .defi-votes__badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-weight:700;font-size:12px;text-transform:uppercase;letter-spacing:.06em}
    .defi-votes__badge--verified{background:rgba(34,197,94,.12);color:#4ade80;border:1px solid rgba(34,197,94,.4)}
    .defi-votes__badge--unverified{background:rgba(148,163,184,.1);color:#94a3b8;border:1px solid rgba(148,163,184,.3)}
    .defi-votes__badge svg{width:12px;height:12px}
    .defi-votes__stats{display:flex;gap:14px;flex-wrap:wrap;color:var(--defi-text-dim,#cbd5e1);font-variant-numeric:tabular-nums}
    .defi-votes__stat strong{color:var(--defi-text,#e6ebff);font-weight:700;margin-right:4px}
    .defi-votes__bar{height:6px;background:rgba(148,163,184,.15);border-radius:3px;overflow:hidden}
    .defi-votes__bar-fill{height:100%;background:linear-gradient(90deg,#4ade80,#86efac);transition:width .4s ease}
    .defi-votes__actions{display:flex;gap:8px;flex-wrap:wrap}
    .defi-votes__btn{padding:6px 12px;border-radius:8px;font:600 12px/1 inherit;border:1px solid var(--defi-border,rgba(148,163,184,.4));background:transparent;color:var(--defi-text,#e6ebff);cursor:pointer;transition:all .15s;display:inline-flex;align-items:center;gap:6px}
    .defi-votes__btn:hover:not(:disabled){background:rgba(148,163,184,.08)}
    .defi-votes__btn:disabled{opacity:.5;cursor:not-allowed}
    .defi-votes__btn--up.is-active{background:rgba(34,197,94,.12);color:#4ade80;border-color:rgba(34,197,94,.5)}
    .defi-votes__btn--down.is-active{background:rgba(239,68,68,.12);color:#fca5a5;border-color:rgba(239,68,68,.5)}
    .defi-votes__notice{font-size:12px;color:var(--defi-text-dim,#94a3b8);font-style:italic}
    .defi-votes__notice--err{color:#fca5a5;font-style:normal}
    .defi-votes__link{display:inline-flex;align-items:center;min-height:24px;padding:0;border:0;background:none;font:inherit;color:var(--defi-accent);text-decoration:underline;cursor:pointer}
  `;

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement("style");
    s.id = STYLE_ID; s.textContent = CSS;
    document.head.appendChild(s);
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function shieldSvg() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>';
  }

  /* "" is the SAME ORIGIN, not "unconfigured". The worker serves this site and
     its /api/* routes from one origin, so a relative /api/votes/… reaches it.
     Guards of the form `if (!base) bail` read the empty default as "no backend"
     — the Phase 0 bug — and here it surfaced as every vote widget on
     /dashboard/risk-profiler/ rendering "Worker URL not set on this page."
     Do not reintroduce a truthiness check on this value. */
  function workerBase() {
    return (window.DEFI_RISK_WORKER_URL ?? "").replace(/\/$/, "");
  }

  let voter = { status: "checking", wallet: null };   // a pageWallet() answer
  const lastRead = new WeakMap();                      // widget -> its latest read; an earlier answer is dropped

  /** What stands between the visitor and a vote, as HTML. "" when nothing does. */
  function whyNot() {
    if (voter.wallet) return "";
    if (voter.status === "none-linked") return '<button type="button" class="defi-votes__link" data-link-wallet>Link a wallet</button> to cast a vote.';
    if (voter.status === "unreadable") return "We could not check your account, so you cannot vote right now. Reload the page to try again.";
    const at = window.location;
    return '<a class="defi-votes__link" href="/account/?next=' + encodeURIComponent(at.pathname + at.search + at.hash) + '">Sign in</a> to cast a vote.';
  }

  // The widget is drawn anew with each answer, so a live region inside it would be new as well.
  function say(text) {
    if (window.DefiStatus && document.body) window.DefiStatus.announce(document.body, text);
  }

  function render(el, data, status) {
    const slug = el.dataset.defiVotes;
    // No answer is not zero votes (#1043, #138): show no counts and no badge.
    if (!data) {
      const loading = !!(status && status.loading);
      el.innerHTML = '<div class="defi-votes__head"><div class="defi-votes__heading">' +
        '<h3 class="defi-votes__name">' + escapeHtml(el.dataset.defiVotesLabel || slug) + '</h3>' +
        (el.dataset.defiVotesCat ? '<div class="defi-votes__cat">' + escapeHtml(el.dataset.defiVotesCat) + '</div>' : '') +
        '</div><span class="defi-votes__badge defi-votes__badge--unverified">' + (loading ? "Loading votes…" : "Votes unavailable") + '</span></div>' +
        (loading ? "" : '<div class="defi-votes__notice defi-votes__notice--err" role="status">' + escapeHtml(status ? status.text : "Community votes could not be loaded.") + '</div>');
      return;
    }
    const verified = data && data.verified;
    const total = (data && data.total) || 0;
    const up = (data && data.up) || 0;
    const down = (data && data.down) || 0;
    const score = data && data.score;
    const quorum = (data && data.quorum) || 25;
    const fillPct = total === 0 ? 0 : Math.round((up / total) * 100);
    const mineVote = data && data.mine && data.mine.vote;
    const canVote = !!voter.wallet;
    const badgeHtml = verified
      ? '<span class="defi-votes__badge defi-votes__badge--verified">' + shieldSvg() + 'Verified by community</span>'
      : '<span class="defi-votes__badge defi-votes__badge--unverified">' + shieldSvg() + 'Awaiting quorum (' + total + '/' + quorum + ')</span>';
    const noticeHtml = status
      ? '<div class="defi-votes__notice' + (status.error ? ' defi-votes__notice--err' : '') + '">' + escapeHtml(status.text) + '</div>'
      : canVote ? (mineVote ? '<div class="defi-votes__notice">You voted ' + (mineVote === 1 ? "safe" : "unsafe") + '.</div>' : '')
      : '<div class="defi-votes__notice">' + whyNot() + '</div>';

    const label = el.dataset.defiVotesLabel || slug;
    const cat = el.dataset.defiVotesCat || "";
    el.innerHTML =
      '<div class="defi-votes__head">' +
        '<div class="defi-votes__heading">' +
          '<h3 class="defi-votes__name">' + escapeHtml(label) + '</h3>' +
          (cat ? '<div class="defi-votes__cat">' + escapeHtml(cat) + '</div>' : '') +
        '</div>' +
        badgeHtml +
      '</div>' +
      '<div class="defi-votes__stats">' +
        '<span class="defi-votes__stat"><strong>' + (score == null ? '—' : score + '%') + '</strong>safe rating</span>' +
        '<span class="defi-votes__stat"><strong>' + total + '</strong>vote' + (total === 1 ? '' : 's') + '</span>' +
        '<span class="defi-votes__stat"><strong>' + up + '</strong>safe</span>' +
        '<span class="defi-votes__stat"><strong>' + down + '</strong>unsafe</span>' +
      '</div>' +
      '<div class="defi-votes__bar"><div class="defi-votes__bar-fill" style="width:' + fillPct + '%"></div></div>' +
      '<div class="defi-votes__actions">' +
        '<button type="button" class="defi-votes__btn defi-votes__btn--up' + (mineVote === 1 ? ' is-active' : '') + '" data-vote="1"' + (canVote ? '' : ' disabled') + '>👍 Safe</button>' +
        '<button type="button" class="defi-votes__btn defi-votes__btn--down' + (mineVote === -1 ? ' is-active' : '') + '" data-vote="-1"' + (canVote ? '' : ' disabled') + '>👎 Unsafe</button>' +
        (mineVote ? '<button type="button" class="defi-votes__btn" data-vote="0"' + (canVote ? '' : ' disabled') + '>Retract</button>' : '') +
      '</div>' +
      noticeHtml;

    el.querySelectorAll("[data-vote]").forEach((btn) => {
      btn.addEventListener("click", () => onVote(el, slug, Number(btn.dataset.vote)));
    });
  }

  /** then(data) may add a line about what happened before, once the counts are here (null: they are not). */
  async function load(el, then) {
    const slug = el.dataset.defiVotes;
    const base = workerBase();
    const read = {};
    lastRead.set(el, read);
    if (!slug) {
      render(el, null, { text: "Votes cannot be shown here, because the page does not say for which protocol.", error: true });
      return;
    }
    try {
      const url = base + "/api/votes/" + encodeURIComponent(slug) +
        (voter.wallet ? "?wallet=" + encodeURIComponent(voter.wallet) : "");
      const res = await fetch(url, { headers: { "Accept": "application/json" } });
      if (lastRead.get(el) !== read) return;
      if (res.status === 401 || res.status === 403) {
        render(el, null, { text: res.status === 401 ? "Your session has ended. Sign in again to see community votes."
          : "You do not have access to these votes.", error: true });
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || ("HTTP " + res.status));
      if (lastRead.get(el) === read) render(el, data, then ? then(data) : null);
    } catch (e) {
      console.warn("[community-votes] " + slug + " not read:", e.message);
      if (lastRead.get(el) !== read) return;
      render(el, null, { text: (then ? then(null).text + " " : "") + "Community votes could not be loaded. This is not zero votes. Reload the page to try again.", error: true });
    }
  }

  const DONE = (vote) => ({ text: vote === 0 ? "Vote retracted." : "Thanks — vote recorded.", error: false });

  async function onVote(el, slug, vote) {
    const base = workerBase();
    const wallet = voter.wallet;
    if (!wallet) return;
    const hadFocus = el.contains(document.activeElement);
    el.querySelectorAll("[data-vote]").forEach((b) => (b.disabled = true));
    let result;
    try {
      let res;
      if (vote === 0) {
        res = await fetch(base + "/api/votes/" + encodeURIComponent(slug) + "?wallet=" + encodeURIComponent(wallet), {
          method: "DELETE",
        });
      } else {
        res = await fetch(base + "/api/votes/" + encodeURIComponent(slug), {
          method: "POST",
          headers: { "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({ wallet, vote }),
        });
      }
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || ("HTTP " + res.status));
      result = DONE(vote);
      lastRead.delete(el);   // a read still under way knows less than this answer
      render(el, data, result);
    } catch (e) {
      // A lost answer does not say whether the vote was saved. The counts do:
      // they come with this wallet's own vote.
      console.warn("[community-votes] vote on " + slug + " failed:", e.message);
      result = { text: "We could not confirm your vote.", error: true };
      await load(el, (data) => {
        const mine = data && data.mine ? data.mine.vote : 0;
        if (data) result = mine === vote ? DONE(vote) : { text: vote === 0 ? "Your vote was not retracted. Try again." : "Your vote was not saved. Try again.", error: true };
        return result;
      });
    }
    say(result.text);
    // The pressed button was drawn anew; after a retraction it is gone.
    if (hadFocus && (document.activeElement === document.body || el.contains(document.activeElement))) {
      const next = el.querySelector('[data-vote="' + vote + '"]') || el.querySelector("[data-vote]") || el;
      if (next === el) el.tabIndex = -1;
      next.focus();
    }
  }

  function init() {
    const targets = document.querySelectorAll("[data-defi-votes]");
    if (!targets.length) return;
    injectStyle();
    targets.forEach((el) => {
      el.classList.add("defi-votes");
      render(el, null, { loading: true });
    });
    const loadAll = () => document.querySelectorAll("[data-defi-votes]").forEach((el) => load(el));
    const dw = window.DefiWallet;
    if (dw && typeof dw.onPageWallet === "function") {
      dw.onPageWallet((page) => {
        voter = page;
        if (page.status !== "checking") loadAll();
      });
      return;
    }
    voter = { status: "signed-out", wallet: null };   // without wallet-connect.js nobody can vote; the counts are public
    loadAll();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
