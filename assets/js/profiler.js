/* DeFi Scoring – profiler.js
 *
 * Compares what a wallet holds with a target risk profile. window.DefiProfiler:
 *
 *   profile({ wallet, portfolio, target, target_profile_id, onLocal })
 *       resolves to the result below. onLocal(result), if given, is called
 *       before the AI request with every figure that needs no AI answer.
 *   describe(portfolio)    what the wallet holds, by share of its priced value
 *   classOf(position)      the asset class of one holding, or "unclassified"
 *   classLabel(key)        a class name as the page prints it
 *   displayName(position)  a token's own name, made safe to print
 *   percent(share)         a 0-1 share as the page prints it
 *   alignmentRow(score)    label, class and sentence for an alignment score
 *
 * Two modes:
 *   1. LOCAL  – runs only with a complete, priced allocation whose classes are
 *               known. Computes alignment score, concentration, limit-breach
 *               checks and a rule-based summary from the actual portfolio and
 *               the chosen target profile.
 *   2. AI     – the local result is sent to the Worker (window.DEFI_RISK_WORKER_URL,
 *               or this site), which answers with a summary and 3-5 project
 *               recommendations. If it does not answer, or its answer is not
 *               usable, the local result is returned with source: "local".
 *
 * Result shape (consumed by dashboard-risk.js):
 *   {
 *     score: 0-100 or null,               // alignment to target
 *     unavailable: true,                  // with score null: withheld, because of
 *     reason, reasons, sentences,         //   these (see withheldReasons), most serious first
 *     summary: string,
 *     recommendations: string[],          // bulletable text recs
 *     limit_breaches: string[],
 *     concentration: { [protocolName]: pctOfPortfolio },
 *     class_actual: { [classKey]: shareOfPortfolio },   // 0-1, "unclassified" included
 *     holdings: describe(portfolio),      // null once the session has ended
 *     source: "ai" | "local" | null,
 *   }
 */
(function () {
  // _data/risk_profiles.yml, as the page carries it. dashboard-risk.js runs after this file.
  const el = typeof document !== "undefined" && document.getElementById("defi-risk-profiles");
  if (el) {
    const data = JSON.parse(el.textContent);
    window.DEFI_PROTOCOL_CLASSES = data.protocol_classes;
    window.DEFI_CLASS_LABELS = data.class_labels;
    window.DEFI_HOLDING_GROUPS = data.holding_groups;
    window.DEFI_KNOWN_TOKENS = data.known_tokens;
    window.DEFI_RISK_PROFILES = data.profiles;
  }

  // With more than this share of the priced value unclassified, an alignment
  // score would mostly measure what this page cannot classify. Nothing is then
  // scored, held against a limit or recommended, and no AI request is made.
  const MAX_UNCLASSIFIED_SHARE = 0.25;
  const UNCLASSIFIED = "unclassified";

  const own = (map, key) => (map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined);

  // ---- What a holding is -----------------------------------------------------

  // Chain and contract decide what a token is. Whoever deploys a token picks its
  // name and symbol, so one that calls itself "Aave" is not a position in Aave.
  function knownToken(position) {
    if (!position.contract || !position.chainId) return null;
    const chain = String(position.chainId).toLowerCase();
    const contract = String(position.contract).toLowerCase();
    return (window.DEFI_KNOWN_TOKENS || []).find((t) => t.chain === chain && t.contract === contract) || null;
  }

  // The protocol a holding is a position in, or null. Only a position reported
  // without a contract is looked up by name.
  function protocolOf(position) {
    if (position.contract) {
      const token = knownToken(position);
      return (token && token.protocol) || null;
    }
    return own(window.DEFI_PROTOCOL_CLASSES, position.name) ? position.name : null;
  }

  // The one place a class is decided: the score, the long-tail tile, the limits,
  // the chart and its table all read the shares describe() builds from it.
  function classOf(position) {
    const protocol = protocolOf(position);
    return (protocol && own(window.DEFI_PROTOCOL_CLASSES, protocol)) || UNCLASSIFIED;
  }

  function classLabel(key) {
    return own(window.DEFI_CLASS_LABELS, key) || String(key).replace(/_/g, " ");
  }

  // A class if there is one, otherwise a plain name for what is held.
  function groupLabel(position) {
    const cls = classOf(position);
    if (cls !== UNCLASSIFIED || !position.contract) return classLabel(cls);
    const token = knownToken(position);
    const group = position.contract === "native" ? "native" : (token && token.group) || "other";
    return own(window.DEFI_HOLDING_GROUPS, group) || "Other tokens";
  }

  // A native coin is the same asset wherever it is used; a token is only itself
  // on its own chain.
  function assetKey(position) {
    if (position.contract === "native") return "native:" + position.symbol;
    if (position.contract) return position.chainId + ":" + String(position.contract).toLowerCase();
    return "position:" + position.name;
  }

  // Token names are untrusted text. Control and direction characters could
  // rearrange the sentence around a name, and a very long one would bury it.
  function displayName(position) {
    const name = String((position && (position.name || position.symbol)) || "")
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, "").trim();
    if (!name) return "Unnamed token";
    const letters = Array.from(name); // an emoji is two units of a string
    return letters.length > 28 ? letters.slice(0, 27).join("") + "…" : name;
  }

  function isPriced(position) {
    return !!position && position.price_status === "priced" && typeof position.value_usd === "number" &&
      Number.isFinite(position.value_usd) && position.value_usd >= 0;
  }

  // What the wallet holds, before any target is involved. Shares are of the
  // value that could be priced; a holding without a price has no share.
  function describe(portfolio) {
    const p = portfolio || {};
    const positions = Array.isArray(p.positions) ? p.positions : [];
    const priced = positions.filter(isPriced);
    const unpriced = positions.filter((x) => !isPriced(x));
    const total = priced.reduce((sum, x) => sum + x.value_usd, 0);
    const chains = Array.isArray(p.chains) ? p.chains : [];
    // As on the RWA pages (mayBeCut): a list from the explorer, or one of 100 tokens, may leave some out.
    const cut = (c) => c.token_list === "recent_only" || (c.sources || []).includes("etherscan") || (c.tokens || []).filter((t) => t && t.contract !== "native").length >= 100;
    const failed = chains.filter((c) => !c || c.error || (c.errors && c.errors.length) || cut(c));
    const chainNames = (list) => list.map((c) => c && (c.chainName || c.chain)).filter(Boolean);

    const classes = {}, protocols = {}, groups = {}, assets = {};
    let unknown = 0; // held in tokens this page cannot place: not a coin, not in the lists
    const add = (map, key, share) => { map[key] = (map[key] || 0) + share; };
    if (Number.isFinite(total) && total > 0) {
      priced.forEach((x) => {
        const share = x.value_usd / total;
        const protocol = protocolOf(x);
        add(classes, classOf(x), share);
        if (classOf(x) === UNCLASSIFIED && x.contract !== "native" && !knownToken(x)) unknown += share;
        add(groups, groupLabel(x), share);
        if (protocol) add(protocols, protocol, share);
        const asset = assets[assetKey(x)] || (assets[assetKey(x)] = { name: displayName(x), chains: [], share: 0 });
        asset.share += share;
        if (x.chain && !asset.chains.includes(x.chain)) asset.chains.push(x.chain);
      });
    }
    return {
      priced, unpriced, total,
      unpricedCount: Math.max(unpriced.length, Number(p.unpricedCount) || 0),
      chains: chainNames(chains), failedCount: failed.length, failedChains: chainNames(failed),
      classes, protocols, unknown,
      groups: Object.keys(groups).map((label) => ({ label, share: groups[label] })).sort((a, b) => b.share - a.share),
      largest: Object.values(assets).sort((a, b) => b.share - a.share)[0] || null,
    };
  }

  // ---- Why no score is given -------------------------------------------------

  // An allocation needs a measured, non-zero denominator, and classes. A partial
  // scan, an unpriced holding or a mostly unclassified wallet has neither. The
  // reasons are separate because what a reader can do about them differs: a read
  // that failed can be tried again, a token without a price cannot.
  function withheldReasons(portfolio, held) {
    if (window.DefiAuth && window.DefiAuth.isSessionExpired && window.DefiAuth.isSessionExpired()) return ["session_ended"];
    const p = portfolio;
    // An answer without pricingStatus is the native-balance fallback in
    // dashboard.js, which stands in when the portfolio service did not answer.
    if (!p || p.unavailable || p.status === "unavailable" || !p.pricingStatus || typeof p.unpricedCount !== "number" ||
        !Array.isArray(p.chains) || !p.chains.length || !Array.isArray(p.positions)) return ["not_answered"];
    const reasons = [];
    if (p.partial || p.status === "partial" || held.failedCount) reasons.push("partial_scan");
    if (p.stale || p.status === "stale") reasons.push("stale");
    if (held.unpricedCount || p.pricingStatus !== "complete") reasons.push("unpriced");
    if (!(Number.isFinite(held.total) && held.total > 0)) {
      // With a chain unread or a price missing, "nothing held" is not known.
      if (!reasons.length) reasons.push("no_priced_allocation");
    } else if ((held.classes[UNCLASSIFIED] || 0) > MAX_UNCLASSIFIED_SHARE) reasons.push("mostly_unclassified");
    return reasons;
  }

  const percent = (share) => (share * 100).toFixed(1).replace(/\.0$/, "") + "%";

  // "A", "A and B", "A, B and C", "A, B, C and 9 more".
  function listOf(names, total, max) {
    const shown = names.slice(0, max);
    const more = Math.max(total, names.length) - shown.length;
    const parts = more > 0 ? shown.concat(more + " more") : shown;
    return parts.length < 2 ? parts.join("") : parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1];
  }

  function explain(reason, held) {
    if (reason === "session_ended") return "Sign in again to see your allocation.";
    if (reason === "not_answered") return "The portfolio service did not answer, so your holdings could not be read. This does not mean the wallet is empty.";
    if (reason === "partial_scan") {
      const names = held.failedChains.length ? listOf(held.failedChains, held.failedCount, 6)
        : held.failedCount === 1 ? "One chain" : "Some chains";
      return names + " could not be read completely, so your full allocation is not known.";
    }
    if (reason === "stale") return "These balances are out of date, so they are not compared with a target.";
    if (reason === "unpriced") {
      const n = held.unpricedCount;
      const names = held.unpriced.filter(Boolean).map((x) => displayName(x) + (x.chain ? " (" + x.chain + ")" : ""));
      const it = n === 1 ? "it" : "them";
      return (n === 1 ? "1 token has no price" : (n > 1 ? n : "Some") + " tokens have no price") +
        (names.length ? ": " + listOf(names, n, 5) : "") + ". " +
        (held.total > 0 ? "Without " + it + " your full allocation is not known, and the shares below leave " + it + " out."
          : "Without a price, no share can be worked out.");
    }
    if (reason === "no_priced_allocation") {
      return (held.priced.length ? "Your holdings add up to no value" : "No holdings were found") +
        (held.chains.length ? " on " + listOf(held.chains, held.chains.length, 12) : "") + ", so there is nothing to compare.";
    }
    const share = held.classes[UNCLASSIFIED];
    const part = percent(share) === "100%" ? "all of this wallet's priced value"
      : share > 0.5 ? "most of this wallet (" + percent(share) + " of its priced value)"
      : percent(share) + " of this wallet's priced value";
    // The only positions in DEFI_KNOWN_TOKENS that carry a protocol.
    return "This page recognises only deposits in Compound's USDC markets so far. It cannot classify " + part +
      ", so there is nothing to compare with a target.";
  }

  // ---- The comparison --------------------------------------------------------

  function alignmentScore(actual, target) {
    // 100 - sum of absolute deltas (in pp), capped at 100. Lower drift = higher score.
    const keys = new Set([...Object.keys(actual), ...Object.keys(target)]);
    let drift = 0;
    keys.forEach((k) => { drift += Math.abs((actual[k] || 0) - (target[k] || 0)); });
    // drift is on 0..2 scale (sum of abs diffs of two prob distributions).
    const pct = Math.max(0, Math.min(100, 100 - (drift / 2) * 100));
    return Math.round(pct);
  }

  // The single-protocol limit is about protocols, so a token held in the wallet
  // is never reported as a breach of it.
  function checkLimits(concentration, target, longTailPct) {
    const breaches = [];
    if (target.target) {
      const t = target.target;
      if (longTailPct > t.max_long_tail_pct) {
        breaches.push("Long-tail exposure " + longTailPct.toFixed(1) + "% exceeds target max " + t.max_long_tail_pct + "%");
      }
      Object.entries(concentration).forEach(([proto, pct]) => {
        if (pct > t.max_single_protocol_pct) {
          breaches.push(proto + " concentration " + pct.toFixed(1) + "% exceeds target max " + t.max_single_protocol_pct + "%");
        }
      });
    }
    return breaches;
  }

  // The one alignment table (#523): the label and class on the risk page and the
  // summary sentence here read the same rows. Highest floor first.
  const ALIGNMENT = [
    { label: "On target", cls: "defi-alignment--on-target", floor: 85,
      summary: (name, breaches) => "Your portfolio is closely aligned with the " + name + " target. " + (breaches.length ? "Address the listed limit breaches to stay on profile." : "Maintain current allocations and monitor for drift.") },
    { label: "Slight drift", cls: "defi-alignment--slight-drift", floor: 65,
      summary: (name) => "Slight drift from the " + name + " target. Consider rebalancing the most over-weighted asset class to tighten alignment." },
    { label: "Drifting", cls: "defi-alignment--drifting", floor: 40,
      summary: (name) => "Meaningful drift from the " + name + " target. Several class weights are out of band; rebalancing is recommended." },
    { label: "Off target", cls: "defi-alignment--off-target", floor: 0,
      summary: (name) => "Portfolio is significantly off the " + name + " target — large class-weight gaps and/or limit breaches. A structured rebalance is recommended." },
  ];
  function alignmentRow(score) {
    return ALIGNMENT.find((r) => score >= r.floor) || ALIGNMENT[ALIGNMENT.length - 1];
  }

  function localSummary(target, score, breaches) {
    return alignmentRow(score).summary(target.name || "selected", breaches);
  }

  // "Blue-chip lending" inside a sentence is "blue-chip lending"; "ETH and BTC
  // pools" keeps its capitals.
  function inSentence(label) {
    return /^[A-Z][a-z]/.test(label) ? label[0].toLowerCase() + label.slice(1) : label;
  }

  function localRecommendations(target, actual, breaches, unknown) {
    const recs = [];
    if (unknown >= 0.02) recs.push("Find out first what the " + percent(unknown) + " in tokens this page does not recognise is. The steps below count it as missing from every class.");
    const t = target.weights || {};
    const sorted = Object.keys(t).map((k) => ({ k, delta: (actual[k] || 0) - (t[k] || 0) }))
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    sorted.slice(0, 3).forEach((d) => {
      const pp = Math.round(Math.abs(d.delta) * 100);
      if (pp < 2) return;
      recs.push((d.delta > 0 ? "Reduce " : "Increase ") + inSentence(classLabel(d.k)) + " by about " + pp + " percentage points to match the target.");
    });
    breaches.slice(0, 2).forEach((b) => recs.push("Resolve breach: " + b));
    if (!recs.length) recs.push("Allocations are within tolerance. Monitor weekly and re-run when positions change.");
    return recs;
  }

  async function tryAi({ wallet, score, target, breaches, unknown }) {
    const base = (window.DEFI_RISK_WORKER_URL ?? "").replace(/\/$/, "");
    const root = base || "/";
    const recentActivity = "Target profile: " + (target.name || "n/a") +
      " · Alignment score: " + score + "/100" +
      " · Limit breaches: " + (breaches.length ? breaches.join("; ") : "none") +
      (unknown ? " · Held in tokens the page does not recognise: " + percent(unknown) : "");
    try {
      const res = await fetch(root, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          wallet,
          alignmentScore: score,
          recentActivity,
        }),
      });
      if (!res.ok) throw new Error("Worker " + res.status);
      const data = await res.json();
      const answer = data && data.success && data.profile;
      if (!answer) throw new Error("Worker returned no profile");
      // `_raw` marks a stand-in the Worker writes when the model's answer could
      // not be read. Its text is about the failure, not about this wallet.
      if ("_raw" in answer) throw new Error("the model's answer was not readable");
      const recs = (Array.isArray(answer.recommendations) ? answer.recommendations : []).filter(Boolean).map((r) => {
        if (typeof r === "string") return r;
        return (r.project || "Recommendation") + (r.riskLevel ? " (" + r.riskLevel + " risk)" : "") + (r.reason ? ": " + r.reason : "");
      });
      // Both parts or neither: the page names one author for the whole card.
      if (typeof answer.summary !== "string" || !answer.summary.trim() || !recs.length) throw new Error("the model's answer was incomplete");
      return { summary: answer.summary, recommendations: recs };
    } catch (e) {
      console.warn("AI summary failed, using the rule-based one:", e.message);
      return null;
    }
  }

  async function profile({ wallet, portfolio, target, target_profile_id, onLocal }) {
    const held = describe(portfolio);
    const reasons = withheldReasons(portfolio, held);
    if (reasons.length) {
      const sentences = reasons.map((r) => explain(r, held));
      return {
        wallet, target_profile_id, score: null, unavailable: true, reason: reasons[0], reasons, sentences,
        summary: sentences.join(" "),
        recommendations: [], limit_breaches: [], concentration: {}, class_actual: {},
        holdings: reasons[0] === "session_ended" ? null : held, source: null,
      };
    }
    const actual = held.classes;
    const concentration = {};
    Object.keys(held.protocols).forEach((name) => { concentration[name] = held.protocols[name] * 100; });

    const score = alignmentScore(actual, target.weights || {});
    const breaches = checkLimits(concentration, target, (actual.long_tail || 0) * 100);
    const local = {
      wallet,
      target_profile_id,
      score,
      summary: localSummary(target, score, breaches),
      recommendations: localRecommendations(target, actual, breaches, held.unknown),
      limit_breaches: breaches,
      concentration,
      class_actual: actual,
      holdings: held,
      source: "local",
    };
    if (onLocal) onLocal(local);
    const ai = await tryAi({ wallet, score, target, breaches, unknown: held.unknown });
    return ai ? Object.assign({}, local, ai, { source: "ai" }) : local;
  }

  window.DefiProfiler = { profile, describe, classOf, classLabel, displayName, percent, alignmentRow };
})();
