import { errorBody } from "../lib/error-body.js";
import { json } from "../lib/json-response.js";
import { sha256 } from "../lib/sha256-hex.js";

/* ----------------------------- AI risk profile ----------------------------- */

export async function handleProfile(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }

  const { wallet, alignmentScore, deFiScore, recentActivity } = body;
  if (!wallet || (alignmentScore == null && deFiScore == null)) {
    return json({ success: false, error: "wallet and alignmentScore are required" }, 400);
  }
  if (alignmentScore != null && !(typeof alignmentScore === "number" && alignmentScore >= 0 && alignmentScore <= 100)) {
    return json({ success: false, error: "alignmentScore must be a number from 0 to 100" }, 400);
  }
  // `deFiScore` is what this site's own pages sent before `alignmentScore`
  // existed: the same 0-100 figure under the name of a 300-850 score. The two
  // cannot be told apart by value, so the prompt gives the number no scale.
  const scoreLine = alignmentScore != null
    ? "Alignment with the chosen target profile: " + alignmentScore + " out of 100 (100 means the holdings match that profile exactly)"
    : "Score sent by the page: " + deFiScore + " (its scale is not known, so do not interpret it)";

  // The line itself is part of the key, so no answer outlives the wording it
  // was written from.
  const cacheKey = "profile:" + (await sha256(wallet + "|" + scoreLine + "|" + (recentActivity || "")));
  if (env.PROFILE_CACHE) {
    const hit = await env.PROFILE_CACHE.get(cacheKey, "json");
    if (hit) return json({ success: true, profile: hit, cached: true, timestamp: new Date().toISOString() });
  }

  let aiResponse;
  try {
    aiResponse = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
      messages: [
        {
          role: "system",
          content:
            "You are a senior DeFi risk advisor. Analyze the user's wallet data and give a concise risk profile + 3-5 tailored crypto project recommendations.\n" +
            "Output ONLY valid JSON in this exact format (no extra text, no markdown fences):\n" +
            "{\n" +
            "  \"riskProfile\": \"Conservative / Moderate / Aggressive\",\n" +
            "  \"summary\": \"short 2-3 sentence summary\",\n" +
            "  \"recommendations\": [\n" +
            "    { \"project\": \"project name\", \"reason\": \"why it fits this user\", \"riskLevel\": \"Low/Medium/High\" }\n" +
            "  ]\n" +
            "}",
        },
        {
          role: "user",
          content:
            "Wallet address: " + wallet + "\n" +
            scoreLine + "\n" +
            "Recent activity summary: " + (recentActivity || "No activity provided"),
        },
      ],
      max_tokens: 800,
      temperature: 0.7,
    });
  } catch (e) {
    return json(errorBody("profile", e, "AI call failed"), 502);
  }

  const raw = (aiResponse && (aiResponse.response || aiResponse)) || "";
  let profile;
  try {
    const cleaned = String(raw).replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
    profile = JSON.parse(cleaned);
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) throw new Error("not a JSON object");
  } catch (e) {
    // Nobody determined a profile, so none is named.
    return json(errorBody("profile", e, "The AI answer could not be read. Try again."), 502);
  }

  if (env.PROFILE_CACHE && profile.recommendations && profile.recommendations.length) {
    const ttl = Number(env.CACHE_TTL_SECONDS || "600");
    await env.PROFILE_CACHE.put(cacheKey, JSON.stringify(profile), { expirationTtl: ttl });
  }

  return json({ success: true, profile, cached: false, timestamp: new Date().toISOString() });
}
