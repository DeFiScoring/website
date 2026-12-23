import { errorBody } from "../lib/error-body.js";
import { json } from "../lib/json-response.js";
import { isValidWallet } from "./watchlist.js";

/* ------------------------------ Community votes ----------------------------- */
// Verified-by-DeFiScoring social-proof badge. Wallet-gated, one vote per
// (wallet, protocol). See migrations/0003_community_votes.sql.
//
// GET    /api/votes/:slug                 -> aggregate { up, down, total, score, verified }
// POST   /api/votes/:slug { wallet, vote, comment? } -> upsert (vote ∈ {1,-1})
// DELETE /api/votes/:slug?wallet=0x..     -> retract caller's vote
//
// "Verified" is computed from a quorum + ratio rule so a single +1 doesn't
// confer a badge:  total ≥ 25 AND up/total ≥ 0.70.

const VOTES_QUORUM = 25;
const VOTES_VERIFIED_RATIO = 0.7;

async function aggregateVotes(env, slug) {
  const r = await env.HEALTH_DB.prepare(
    "SELECT " +
    "  SUM(CASE WHEN vote =  1 THEN 1 ELSE 0 END) AS up, " +
    "  SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END) AS down, " +
    "  COUNT(*) AS total " +
    "FROM community_votes WHERE protocol_slug = ?"
  ).bind(slug).first();
  const up = Number((r && r.up) || 0);
  const down = Number((r && r.down) || 0);
  const total = Number((r && r.total) || 0);
  const score = total === 0 ? null : Math.round((up / total) * 100);
  const verified = total >= VOTES_QUORUM && (up / total) >= VOTES_VERIFIED_RATIO;
  return { up, down, total, score, verified, quorum: VOTES_QUORUM };
}

export async function handleVotesGet(slug, env, url) {
  if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) {
    return json({ success: false, error: "Invalid protocol slug" }, 400);
  }
  if (!env.HEALTH_DB) return json({ success: false, error: "D1 binding HEALTH_DB not configured" }, 503);
  try {
    const agg = await aggregateVotes(env, slug);
    let mine = null;
    const wallet = url.searchParams.get("wallet");
    if (wallet && isValidWallet(wallet)) {
      const r = await env.HEALTH_DB.prepare(
        "SELECT vote, comment, updated_at FROM community_votes WHERE wallet = ? AND protocol_slug = ?"
      ).bind(wallet.toLowerCase(), slug).first();
      mine = r ? { vote: Number(r.vote), comment: r.comment, updated_at: Number(r.updated_at) } : null;
    }
    return json({ success: true, slug, ...agg, mine, timestamp: new Date().toISOString() });
  } catch (e) {
    return json(errorBody("votes get", e, "DB read failed"), 500);
  }
}

export async function handleVotesPost(slug, request, env) {
  if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) {
    return json({ success: false, error: "Invalid protocol slug" }, 400);
  }
  if (!env.HEALTH_DB) return json({ success: false, error: "D1 binding HEALTH_DB not configured" }, 503);
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }
  const wallet = body && body.wallet;
  const vote = body && Number(body.vote);
  const comment = body && typeof body.comment === "string" ? body.comment.trim().slice(0, 280) : null;
  if (!isValidWallet(wallet)) return json({ success: false, error: "Valid wallet address required" }, 400);
  if (vote !== 1 && vote !== -1) return json({ success: false, error: "vote must be 1 or -1" }, 400);
  const w = wallet.toLowerCase();
  const now = Date.now();
  try {
    await env.HEALTH_DB.prepare(
      "INSERT INTO community_votes (wallet, protocol_slug, vote, comment, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (wallet, protocol_slug) DO UPDATE SET " +
      "  vote = excluded.vote, comment = excluded.comment, updated_at = excluded.updated_at"
    ).bind(w, slug, vote, comment, now, now).run();
    const agg = await aggregateVotes(env, slug);
    return json({ success: true, slug, ...agg, mine: { vote, comment, updated_at: now } });
  } catch (e) {
    return json(errorBody("votes post", e, "DB write failed"), 500);
  }
}

export async function handleVotesDelete(slug, env, url) {
  if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) {
    return json({ success: false, error: "Invalid protocol slug" }, 400);
  }
  if (!env.HEALTH_DB) return json({ success: false, error: "D1 binding HEALTH_DB not configured" }, 503);
  const wallet = url.searchParams.get("wallet");
  if (!isValidWallet(wallet)) return json({ success: false, error: "Valid wallet query param required" }, 400);
  try {
    await env.HEALTH_DB.prepare(
      "DELETE FROM community_votes WHERE wallet = ? AND protocol_slug = ?"
    ).bind(wallet.toLowerCase(), slug).run();
    const agg = await aggregateVotes(env, slug);
    return json({ success: true, slug, ...agg, mine: null });
  } catch (e) {
    return json(errorBody("votes delete", e, "DB delete failed"), 500);
  }
}
