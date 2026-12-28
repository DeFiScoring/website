// dashboard/settings.html: billing portal, sign-out and the link to the wallets.
(function () {
  var portalBtn = document.getElementById('ds-billing-portal-btn');
  var signoutBtn = document.getElementById('ds-signout-btn');
  var signedOutBanner = document.getElementById('ds-settings-signed-out');

  function syncAuthState() {
    var auth = window.DefiAuth;
    var session = auth ? auth.snapshot() : { ready: true };
    var isSignedIn = !!(session.isSignedIn && !session.sessionExpired);
    // Until the session check has answered, say nothing either way.
    if (signedOutBanner) signedOutBanner.hidden = isSignedIn || !session.ready;
    [portalBtn, signoutBtn].forEach(function (b) { if (b) b.disabled = !isSignedIn; });
  }

  // This file is deferred and comes before auth.js, so window.DefiAuth is still
  // undefined here. All deferred scripts have run by DOMContentLoaded: bind there.
  function bindAuth() {
    if (window.DefiAuth && typeof window.DefiAuth.subscribe === 'function') {
      window.DefiAuth.subscribe(syncAuthState);
      window.addEventListener('defi:session-expired', syncAuthState);
    }
    syncAuthState();
  }
  document.addEventListener('DOMContentLoaded', bindAuth);

  function sayNotOpened(status, error) {
    console.warn('[settings] billing portal not opened:', status, error);
    window.DefiToast(status ? 'The billing portal did not open because of a problem on our side. Nothing was changed. Try again in a few minutes.'
      : 'No answer from DeFi Scoring, so the billing portal did not open. Nothing was changed. Check your connection and try again.', 'bad');
  }

  // Open Stripe billing portal
  if (portalBtn) {
    portalBtn.addEventListener('click', async function () {
      var workerUrl = (window.DEFI_RISK_WORKER_URL ?? "").replace(/\/$/, "");
      portalBtn.disabled = true;
      var prevText = portalBtn.textContent;
      portalBtn.textContent = 'Opening…';
      try {
        var res = await fetch(workerUrl + '/api/billing/portal', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ return_to: 'settings' })
        });
        if (res.status === 401) return; // the page says the session ended
        var data = await res.json().catch(function () { return {}; });
        if (data && data.url) { window.location.href = data.url; return; }
        if (data && (data.error === 'no_billing_account' || data.error === 'no_stripe_customer')) {
          // Free tier — no Stripe customer exists, so there is no portal to
          // open. Send them to pricing to start a subscription instead.
          window.location.href = '/pricing/';
          return;
        }
        sayNotOpened(res.status, data && data.error);
      } catch (e) { sayNotOpened(0, e); }
      finally { portalBtn.textContent = prevText; syncAuthState(); }
    });
  }

  // Sign out
  if (signoutBtn) {
    signoutBtn.addEventListener('click', async function () {
      var status = document.getElementById('ds-signout-status');
      status.textContent = '';
      try { await window.DefiAuth.signOut(); }
      catch (e) {
        console.warn('[settings] not signed out:', e);
        status.textContent = e instanceof TypeError
          ? "No answer from DeFi Scoring, so we can't tell whether you were signed out. Check your connection and try again."
          : 'You were not signed out because of a problem on our side. Try again in a few minutes.';
        return;
      }
      window.location.reload();
    });
  }

  document.getElementById('ds-tour-btn').addEventListener('click', function () {
    if (!window.DefiOnboarding) return;
    window.DefiOnboarding.reset();
    window.DefiOnboarding.open();
  });

  // Scroll to wallet picker when "Manage wallets" is clicked
  var manageBtn = document.querySelector('[data-action="open-wallet-picker"]');
  if (manageBtn) {
    manageBtn.addEventListener('click', function () {
      var toggle = document.getElementById('defi-wallet-picker-toggle');
      if (toggle) {
        toggle.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
        setTimeout(function () { toggle.click(); }, 350);
      }
    });
  }
})();
