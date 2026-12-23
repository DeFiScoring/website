import { errorBody } from "../lib/error-body.js";
import { json } from "../lib/json-response.js";
import { sha256 } from "../lib/sha256-hex.js";

/* ----------------------------- AI risk profile ----------------------------- */

export async function handleProfile(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }

  const { wallet, deFiScore, recentActivity } = body;
  if (!wallet || deFiScore == null) {
    return json({ success: false, error: "wallet and deFiScore are required" }, 400);
  }

  const cacheKey = "profile:" + (await sha256(wallet + "|" + deFiScore + "|" + (recentActivity || "")));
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
            "DeFi Credit Score: " + deFiScore + "/850\n" +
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
  } catch {
    profile = {
      riskProfile: "Moderate",
      summary: "AI returned non-JSON output. Please retry.",
      recommendations: [],
      _raw: typeof raw === "string" ? raw.slice(0, 500) : null,
    };
  }

  if (env.PROFILE_CACHE && profile.recommendations && profile.recommendations.length) {
    const ttl = Number(env.CACHE_TTL_SECONDS || "600");
    await env.PROFILE_CACHE.put(cacheKey, JSON.stringify(profile), { expirationTtl: ttl });
  }

  return json({ success: true, profile, cached: false, timestamp: new Date().toISOString() });
}
