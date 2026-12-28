/* DeFi Scoring – wallet-connect.js
 *
 * EIP-6963 + EIP-1193 wallet connector. Discovers all injected wallets
 * (MetaMask, Rabby, Coinbase Wallet, Frame, Trust, etc.) using the modern
 * EIP-6963 announce/request handshake and falls back to legacy
 * window.ethereum when no wallet announces itself.
 *
 * Public API:
 *   DefiWallet.connect()            -> Promise<address|null>
 *   DefiWallet.disconnect()         -> void
 *   DefiWallet.address              -> string|null (follows defi:wallet-changed)
 *   DefiWallet.shorten(addr)        -> "0x1234…abcd"
 *   DefiWallet.on(evt, cb)          -> evt: "change"
 *   DefiWallet.providers            -> [{info, provider}]   (EIP-6963 list)
 *   DefiWallet.connectWith(provider)-> Promise<address|null>
 *   DefiWallet.signingContext()     -> Promise<{chainId, signMessage}>
 *   DefiWallet.problem(error)       -> what to do next, in words, or null when the wallet is not the cause
 *   DefiWallet.provider             -> the EIP-1193 provider to read with, or null
 *   DefiWallet.pageWallet()         -> { status, wallet, signedIn }, see below
 *   DefiWallet.onPageWallet(cb)     -> cb(pageWallet()) now and on every change
 */
(function () {
  const STORAGE_KEY = "defi.wallet";
  const PROVIDER_KEY = "defi.wallet.providerRdns";
  const QUIET_KEY = "defi.wallet.providerQuiet"; // "1": the wallet in use never announces itself
  const listeners = { change: [] };

  const state = {
    address: localStorage.getItem(STORAGE_KEY) || null,
    selectedProvider: null,
    providers: [],
  };
  const bound = new WeakSet(); // providers whose events are already read

  function shorten(addr) { return addr ? addr.slice(0, 6) + "…" + addr.slice(-4) : ""; }

  function emit(evt, payload) {
    (listeners[evt] || []).forEach((fn) => {
      try { fn(payload); } catch (e) { console.warn(evt + " handler failed", e); }
    });
  }

  function setAddress(addr) {
    state.address = addr || null;
    // Signed in, the stored wallet is the account's choice (DefiState.setWallet).
    if (!window.DefiAuth || !window.DefiAuth.snapshot().isSignedIn) {
      if (state.address) localStorage.setItem(STORAGE_KEY, state.address);
      else localStorage.removeItem(STORAGE_KEY);
    }
    emit("change", state.address);
    document.dispatchEvent(new CustomEvent("defi:wallet-changed", { detail: { wallet: state.address } }));
  }

  // The wallet bar picks the signed-in account's wallet and announces it with
  // the same event (DefiState.setWallet). Follow it, or DefiWallet.address
  // keeps naming the wallet of an earlier visit, or none. Capture on window
  // runs before the page's own listeners on document, so they already read the
  // new address. The event is only followed here, never sent a second time.
  function followWallet(event) {
    const next = (event.detail && event.detail.wallet) || null;
    if (String(next || "").toLowerCase() === String(state.address || "").toLowerCase()) return;
    state.address = next;
    emit("change", state.address);
  }
  window.addEventListener("defi:wallet-changed", followWallet, true);

  // ── The wallet a page should describe ─────────────────────────────────
  // Signed in, it is the account's wallet, chosen the way the account bar
  // (wallet-picker.js) chooses it. Signed out, it is a browser wallet that was
  // connected during this visit. `status` keeps apart what a page must not mix up:
  //   "checking"     the session check has not answered, so nothing is known yet
  //   "wallet"       `wallet` is the address to read
  //   "none-linked"  signed in, but no wallet is linked to the account
  //   "unreadable"   the session or the linked wallets could not be read
  //   "signed-out"   not signed in, and no browser wallet is connected
  const SESSION_WAIT_MS = 10000;   // after this, a missing answer is "unreadable"
  const pageListeners = [];
  let waitedTooLong = false;
  let lastPageKey = null;

  function pageWallet() {
    const auth = window.DefiAuth;
    const s = auth && typeof auth.snapshot === "function" ? auth.snapshot() : null;
    const answer = (status, wallet) => ({ status, wallet: wallet || null, signedIn: !!(s && s.isSignedIn) });
    if (s && !s.ready) return answer(waitedTooLong ? "unreadable" : "checking");
    if (s && s.isSignedIn) {
      const linked = (s.wallets || []).map((w) => String(w.wallet_address).toLowerCase());
      const active = window.DefiState && window.DefiState.wallet;
      const wallet = active && linked.includes(String(active).toLowerCase()) ? active : s.primaryWallet || linked[0];
      if (wallet) return answer("wallet", wallet);
      return answer(s.walletsError == null ? "none-linked" : "unreadable");
    }
    if (state.address) return answer("wallet", state.address);
    return answer(s && s.error ? "unreadable" : "signed-out");
  }

  function syncPageWallet() {
    const now = pageWallet();
    const key = now.status + " " + String(now.wallet || "").toLowerCase();
    if (key === lastPageKey) return;
    lastPageKey = key;
    pageListeners.slice().forEach((fn) => {
      try { fn(now); } catch (e) { console.warn("page wallet handler failed", e); }
    });
  }

  // Call it once the page's scripts have run (DOMContentLoaded): the session
  // and page-state scripts may come after the one that asks.
  function onPageWallet(cb) {
    if (!pageListeners.length) {
      if (window.DefiAuth && typeof window.DefiAuth.subscribe === "function") window.DefiAuth.subscribe(syncPageWallet);
      document.addEventListener("defi:wallet-changed", syncPageWallet);
      setTimeout(() => { waitedTooLong = true; syncPageWallet(); }, SESSION_WAIT_MS);
    }
    syncPageWallet();
    pageListeners.push(cb);
    cb(pageWallet());
  }

  // ── EIP-6963 discovery ────────────────────────────────────────────────
  window.addEventListener("eip6963:announceProvider", (event) => {
    const detail = event.detail;
    if (!detail || !detail.info || !detail.provider) return;
    if (state.providers.find((p) => p.info.uuid === detail.info.uuid)) return;
    state.providers.push({ info: detail.info, provider: detail.provider });
    // After a reload, follow the wallet that was picked and not another one.
    if (!state.selectedProvider && detail.info.rdns === localStorage.getItem(PROVIDER_KEY)) bindProviderEvents(detail.provider);
  });
  // Trigger re-announcement of any previously-loaded wallets.
  window.dispatchEvent(new Event("eip6963:requestProvider"));

  function pickProvider() {
    // Prefer last-used wallet by rdns if remembered.
    const rememberedRdns = localStorage.getItem(PROVIDER_KEY);
    if (rememberedRdns) {
      const found = state.providers.find((p) => p.info.rdns === rememberedRdns);
      if (found) return found.provider;
    }
    if (state.providers.length === 1) return state.providers[0].provider;
    if (state.providers.length > 1) {
      // Multiple wallets and no modal available — pick by priority instead of
      // popping a window.prompt (which is hostile UX and can be silently
      // blocked by some browsers). MetaMask wins, then Rabby, Coinbase, etc.
      const priority = ["io.metamask", "io.rabby", "com.coinbase.wallet", "com.trustwallet.app", "app.phantom", "com.exodus"];
      const sorted = [...state.providers].sort((a, b) => {
        const ai = priority.indexOf(a.info.rdns);
        const bi = priority.indexOf(b.info.rdns);
        return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
      });
      const picked = sorted[0];
      if (picked) {
        localStorage.setItem(PROVIDER_KEY, picked.info.rdns);
        return picked.provider;
      }
    }
    // Fallback: legacy window.ethereum (single injected wallet not using EIP-6963).
    return window.ethereum || null;
  }

  function bindProviderEvents(provider) {
    if (!provider || state.selectedProvider === provider) return;
    state.selectedProvider = provider;
    if (typeof provider.on !== "function" || bound.has(provider)) return;
    bound.add(provider);
    // A wallet that is no longer the picked one must not change the address.
    const follow = (addr) => { if (state.selectedProvider === provider) setAddress(addr); };
    provider.on("accountsChanged", (accs) => follow(accs && accs[0] ? accs[0] : null));
    provider.on("chainChanged", () => { /* leave address; pages re-derive */ });
    provider.on("disconnect", () => follow(null));
  }

  // The name of the wallet in use, kept for the next visit. The dialog writes the
  // name of the wallet that is being tried before it answers, so it is set right here.
  let inUse = localStorage.getItem(PROVIDER_KEY);
  let quiet = localStorage.getItem(QUIET_KEY) === "1";
  function remember(provider) {
    if (provider) {
      const known = state.providers.find((p) => p.provider === provider);
      const tried = localStorage.getItem(PROVIDER_KEY);
      // A wallet that does not announce itself (an in-app browser) has only the
      // name the dialog gave it, unless that name is an announced wallet's.
      inUse = known ? known.info.rdns : state.providers.some((p) => p.info.rdns === tried) ? null : tried;
      quiet = !known;
    } else if (!state.address) { inUse = null; quiet = false; }
    if (inUse) localStorage.setItem(PROVIDER_KEY, inUse); else localStorage.removeItem(PROVIDER_KEY);
    if (inUse && quiet) localStorage.setItem(QUIET_KEY, "1"); else localStorage.removeItem(QUIET_KEY);
  }

  async function connectWith(provider) {
    if (!provider) {
      alert("No browser wallet detected.\n\nInstall MetaMask, Coinbase Wallet, Trust, Rabby, Phantom, or Exodus, then refresh this page.");
      return null;
    }
    try {
      const accounts = await provider.request({ method: "eth_requestAccounts" });
      const addr = accounts && accounts[0] ? accounts[0] : null;
      bindProviderEvents(provider);
      remember(provider);
      setAddress(addr);
      return addr;
    } catch (err) {
      console.warn("Wallet connect rejected", err);
      remember(null); // the earlier wallet, if there is one, stays
      return null;
    }
  }

  // The dialog that lists the wallets is needed only when somebody connects one.
  // A page that names it on this script's tag gets it then; others bring their own.
  const modalSrc = document.currentScript && document.currentScript.dataset.modal;
  let modalLoad = null;
  function loadModal() {
    if (window.DefiWalletModal || !modalSrc) return Promise.resolve();
    if (!modalLoad) modalLoad = new Promise((done) => {
      const script = document.createElement("script");
      script.src = modalSrc;
      script.onload = done;
      script.onerror = () => { modalLoad = null; script.remove(); console.warn("[wallet-connect] the wallet dialog did not load"); done(); };
      document.head.appendChild(script);
    });
    return modalLoad;
  }

  async function connect(opener) {
    // Allow late-arriving wallets a moment to announce themselves on first call.
    if (!state.providers.length) {
      window.dispatchEvent(new Event("eip6963:requestProvider"));
      await new Promise((r) => setTimeout(r, 80));
    }
    await loadModal();
    // Prefer the modal if it's loaded — gives the user the auto-detect button
    // plus the curated wallet picker rather than a silent or prompt-based
    // selection. Falls through to direct connect if the modal isn't on the
    // page (e.g. embedded contexts that only load wallet-connect.js).
    if (window.DefiWalletModal && typeof window.DefiWalletModal.open === "function") {
      try {
        const addr = await window.DefiWalletModal.open(opener);
        return addr || null;
      } catch (e) {
        console.warn("[wallet-connect] modal failed, falling back:", e);
      }
    }
    return connectWith(pickProvider());
  }

  function disconnect() {
    setAddress(null);
    remember(null);
  }

  // Bind events on legacy provider too, so accountsChanged still fires when
  // the user connected via injected window.ethereum. Not when a wallet that
  // announces itself was picked: that one is bound when it does.
  if (window.ethereum && typeof window.ethereum.on === "function" && !state.selectedProvider && (!inUse || quiet)) {
    bindProviderEvents(window.ethereum);
  }

  function signingProvider() {
    const provider = state.selectedProvider || window.ethereum;
    if (!provider) throw walletError("wallet_missing");
    return provider;
  }

  // What went wrong in the wallet itself. The site did nothing wrong then, and the
  // session has not ended, so a page must not say either.
  const PROBLEMS = {
    wallet_missing: "No wallet answers on this page. Open or unlock your wallet, then try again.",
    wallet_declined: "The signature was declined. Try again and confirm it in your wallet.",
    wallet_busy: "A request is already open in your wallet. Finish or dismiss it there, then try again.",
    wallet_failed: "Your wallet could not sign the message. Unlock it, then try again.",
    wallet_chain_changed: "Your wallet changed networks. Try again on the network you want to use.",
    wallet_chain_unavailable: "Could not read the wallet network. Unlock your wallet and try again.",
    unsupported_chain: "Switch to Ethereum or Base in your wallet, then try again.",
    user_rejected_signature: "The signature was declined. Try again and confirm it in your wallet.",
  };
  function walletError(code) { return Object.assign(new Error(code), { code }); }
  function problem(e) {
    const code = String((e && (e.code || e.message)) || "").replace(/^nonce_failed:/, "");
    return Object.hasOwn(PROBLEMS, code) ? PROBLEMS[code] : null;
  }

  // Wallets answer with their own numbers (EIP-1193, EIP-1474) or only with a text.
  async function ask(provider, request, otherwise) {
    try { return await provider.request(request); } catch (e) {
      console.warn("[wallet-connect] " + request.method + " refused:", e);
      const n = e && e.code;
      throw walletError(n === 4001 || /reject|denied|declin|cancel/i.test((e && e.message) || "") ? "wallet_declined"
        : n === -32002 ? "wallet_busy"
        : n === 4900 || n === 4901 ? "wallet_chain_unavailable" : otherwise);
    }
  }

  function requestSignature(provider, message, address) {
    // personal_sign expects hex data. The API still verifies the original UTF-8 message.
    const data = "0x" + Array.from(new TextEncoder().encode(message), byte => byte.toString(16).padStart(2, "0")).join("");
    return ask(provider, { method: "personal_sign", params: [data, address] }, "wallet_failed");
  }

  async function readChainId(provider) {
    const chain = await ask(provider, { method: "eth_chainId" }, "wallet_chain_unavailable");
    const id = typeof chain === "string" && /^(?:0x[0-9a-f]+|[1-9][0-9]*)$/i.test(chain) ? Number(chain) : chain;
    if (!Number.isSafeInteger(id) || id < 1) throw walletError("wallet_chain_unavailable");
    return id;
  }

  async function signingContext() {
    const provider = signingProvider();
    const chainId = await readChainId(provider);
    return {
      chainId,
      async signMessage(message, address) {
        if (await readChainId(provider) !== chainId) throw walletError("wallet_chain_changed");
        return requestSignature(provider, message, address);
      },
    };
  }

  async function signMessage(message, address) {
    return requestSignature(signingProvider(), message, address);
  }

  window.DefiWallet = {
    connect,
    connectWith,
    disconnect,
    shorten,
    signingContext,
    signMessage,
    problem,
    get address() { return state.address; },
    get selectedProvider() { return state.selectedProvider; },
    get provider() { return state.selectedProvider || window.ethereum || null; },
    get providers() { return state.providers.slice(); },
    pageWallet,
    onPageWallet,
    on(evt, cb) {
      if (!listeners[evt]) listeners[evt] = [];
      listeners[evt].push(cb);
    },
  };

  // Convenience globals (matches the public API expected by Risk Profiler etc.)
  window.connectWallet = connect;
  window.disconnectWallet = disconnect;
  window.userWallet = state.address;
  listeners.change.push((addr) => { window.userWallet = addr; });
})();
