/* DeFi Scoring – legal-compliance.js
 *
 * Module 3 — Issuer structure and transfer rules.
 * Shows three control facts about the issuer of a detected RWA holding: where it
 * is registered, which identity checks it states, and who may hold or transfer
 * the token. It names no regulatory regime and gives no score, grade or trend
 * (#544, option A). A fact without a dated, sourced record is not shown.
 *
 * Public API:
 *   window.DefiLegalCompliance.render()        -> Promise<void>
 *   window.DefiLegalCompliance.refresh()       -> Promise<void>
 *   window.DefiLegalCompliance.setIssuer(name) -> Promise<void>
 *
 * Listens for `defi:rwa:issuer` events fired by rwa-asset-score.js so the page
 * follows the detected holding.
 */
(function () {
  if (window.DefiLegalCompliance) return;
  // Shared research-record gate (#128): no default issuer, no generic profile, dated records only.
  const R = window.DefiRwaResearch;
  const FACTS = { registeredIn: "Registered in", identityChecks: "Identity checks", transferRestrictions: "Transfer restrictions" };

  const RECORDS = {
    "BlackRock / Securitize": { registeredIn: "United States", identityChecks: "Institutional KYC + ongoing AML monitoring", transferRestrictions: "Whitelist only (qualified purchasers)" },
    "Ondo Finance": { registeredIn: "United States / Cayman Islands", identityChecks: "Buyer checks at issue", transferRestrictions: "Permitted-jurisdiction whitelist" },
    "Circle": { registeredIn: "United States / Ireland (EU)", identityChecks: "Circle Mint account checks", transferRestrictions: "Open transfers · sanctioned-address blocking" },
    "Paxos": { registeredIn: "United States / Singapore", identityChecks: "Account checks at issue and redemption", transferRestrictions: "Open transfers" },
    "Tether": { registeredIn: "British Virgin Islands / El Salvador", identityChecks: "Direct-issuance KYC · secondary market unrestricted", transferRestrictions: "Open transfers · address freezing on enforcement" },
    "Franklin": { registeredIn: "United States", identityChecks: "Investor onboarding via Franklin Templeton", transferRestrictions: "Wallet-level whitelist · Stellar/Polygon" },
    "WisdomTree": { registeredIn: "United States", identityChecks: "Brokerage-grade KYC (WisdomTree Prime)", transferRestrictions: "App-based whitelist" },
    "MakerDAO / Sky": { registeredIn: "Decentralized · vault SPVs in BVI/Cayman", identityChecks: "RWA vault counterparties only", transferRestrictions: "Open transfers · USDS/sUSDS unrestricted" },
    "Centrifuge": { registeredIn: "EU / Switzerland · pool-level SPVs", identityChecks: "Pool-issuer KYC (medium variance)", transferRestrictions: "Per-pool whitelist (high)" },
    "Maple": { registeredIn: "Cayman / Singapore", identityChecks: "Borrower & lender KYC (Maple Direct)", transferRestrictions: "Permissioned pools · KYC-gated" },
  };

  // What the shared gate needs to know about this page: its banner key, name, table and required fields.
  const PAGE = { id: "legal-compliance", title: "Issuer structure and transfer rules", table: RECORDS, facts: true,
    required: ["registeredIn", "identityChecks", "transferRestrictions"] };

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }

  function buildHtml(issuer, record) {
    const rows = Object.entries(FACTS).map(([field, label]) => `
      <div style="display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid rgba(148,163,184,.1)">
        <dt style="font-size:12px;color:var(--defi-text-dim);flex:0 0 38%">${esc(label)}</dt>
        <dd style="font-size:13px;text-align:right;flex:1;margin:0">${esc(record[field])}</dd>
      </div>`).join("");
    return `
      <div class="defi-card">
        <div class="defi-card__title" style="display:flex;justify-content:space-between;align-items:center">
          <span>${PAGE.title}</span>
          <button id="legal-refresh-btn" class="defi-btn defi-btn--ghost" type="button" style="font-size:12px;padding:4px 10px">Refresh</button>
        </div>
        <p style="font-size:13px;margin:8px 0">Issuer: <strong>${esc(issuer)}</strong></p>
        <dl style="margin:0">${rows}</dl>
        <p style="margin:12px 0 0;font-size:12px;color:var(--defi-text-dim);line-height:1.5" data-legal-disclaimer>
          What the source above states, as of its review date. It is not a compliance determination and not legal advice, and it does not enter a score.
        </p>
      </div>`;
  }

  // -------- public render ------------------------------------------------
  function show(container, g) {
    container.innerHTML = R.recordBanner(g, PAGE) + buildHtml(g.key, g.record);
    document.getElementById("legal-refresh-btn").addEventListener("click", view.render);
    return null;
  }

  if (!R) {
    const box = document.getElementById("legal-compliance-container");
    if (box) box.innerHTML = `<p class="defi-card" role="alert">This page did not load completely, so no record can be shown. Reload the page to try again.</p>`;
    return;
  }
  const view = R.mount(PAGE, { box: "legal-compliance-container", key: "legalCompliance", show });
  window.DefiLegalCompliance = { render: view.render, refresh: view.render, setIssuer: view.setIssuer,
    result: view.result, records: RECORDS };
  view.start();
})();
