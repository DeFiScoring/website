import { errorBody } from "../lib/error-body.js";
import { json } from "../lib/json-response.js";

// ---------------------------------------------------------------------------
// Risk Profile Chatbot
//
//   POST /api/chatbot/message  – multi-turn AI chat; returns finalReport
//                                when the model emits structured output.
//   POST /api/chatbot/consent  – optional: store an email address and whether
//                                it may get product updates. The chat never
//                                needs it.
//
// Storage
//   • Lead row             → D1 HEALTH_DB (chatbot_leads, email PK)
//   • Conversation history → KV DEFI_CACHE under "chatbot:{sessionId}", 1h TTL
//
// Privacy
//   The transcript is never persisted to D1; KV ages it out after 60 min.
//   Stored long-term: an email address, only when a visitor gives one, with the
//   choice about product updates. The most recent risk profile is added only
//   when a page sends that address along with the messages.
// ---------------------------------------------------------------------------

const CHAT_HISTORY_TURNS_MAX = 16;     // user+assistant turns kept in context
const CHAT_USER_MSG_MAX_LEN  = 1500;
const CHAT_KV_TTL_SECONDS    = 3600;
const CHAT_REPEAT_TTL_SECONDS = 600;   // the last answer, for a page that did not receive it
const CHAT_LEVELS = { low: "Low", medium: "Medium", high: "High", "very high": "High", critical: "High", extreme: "High", severe: "High" };
const CHAT_VALID_PROFILES    = new Set(["Conservative", "Moderate", "Aggressive"]);

const CHAT_SYSTEM_PROMPT =
  "You are a concise, friendly DeFi Risk Advisor. Ask EXACTLY ONE question per turn. " +
  "Topics to cover, in order: investment goals, DeFi experience, loss tolerance, portfolio size band, " +
  "preferred chains, time horizon. Never ask for personally identifying information. " +
  "After 5–7 questions, OR as soon as the user types 'finish', 'report', or 'done', " +
  "you MUST stop chatting and respond with ONLY a single JSON object (no prose, no markdown fences) of the form:\n" +
  '{"riskProfile":"Conservative|Moderate|Aggressive",' +
  '"summary":"2-3 paragraph personalized summary, plain text, no markdown",' +
  '"recommendations":[{"project":"name","reason":"why","riskLevel":"Low|Medium|High"}],' +
  '"pdfTitle":"Your Personalized DeFi Risk Profile Report"}\n' +
  "Until then, be conversational and helpful but never output JSON.";

function chatIsEmail(s) {
  // Pragmatic email regex (RFC-ish, not perfect but rejects obvious garbage).
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) && s.length <= 254;
}

function chatExtractFinalReport(text) {
  // The model is instructed to return raw JSON. Be lenient: also accept JSON
  // wrapped in ```json ... ``` fences, or with leading/trailing prose.
  if (typeof text !== "string" || text.indexOf("riskProfile") === -1) return null;
  const fence = text.match(/```(?:json)?\s*([\s\S]+?)\s*```/i);
  const candidate = fence ? fence[1] : text;
  const start = candidate.indexOf("{");
  const end   = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(candidate.slice(start, end + 1));
    if (!obj || typeof obj !== "object") return null;
    if (!CHAT_VALID_PROFILES.has(obj.riskProfile)) return null;
    if (typeof obj.summary !== "string" || obj.summary.length < 10) return null;
    if (!Array.isArray(obj.recommendations)) obj.recommendations = [];
    obj.recommendations = obj.recommendations.slice(0, 8).map(function (r) {
      return {
        project:   String((r && r.project)   || "").slice(0, 80),
        reason:    String((r && r.reason)    || "").slice(0, 400),
        riskLevel: CHAT_LEVELS[String((r && r.riskLevel) || "").trim().toLowerCase()] || null,
      };
    });
    obj.pdfTitle = String(obj.pdfTitle || "Your Personalized DeFi Risk Profile Report").slice(0, 120);
    return obj;
  } catch (_) {
    return null;
  }
}

export async function handleChatbotConsent(request, env) {
  if (!env.HEALTH_DB) return json({ success: false, error: "D1 binding HEALTH_DB unavailable" }, 503);

  let payload;
  try { payload = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }

  const email = String((payload && payload.email) || "").trim().toLowerCase();
  if (!chatIsEmail(email)) return json({ success: false, error: "Please enter a valid email address." }, 400);
  // Product updates have a value of their own. Pages from before it existed send
  // consent: true alone, which was the price of starting the chat rather than a
  // choice, so it stores the address and subscribes nobody.
  const marketing = payload.marketing;
  if (marketing === undefined) {
    if (payload.consent !== true) return json({ success: false, error: "Consent must be explicit." }, 400);
  } else if (typeof marketing !== "boolean") {
    return json({ success: false, error: "marketing must be true or false." }, 400);
  }

  // The column has no value for "not asked" and defaults to subscribed, so a new
  // row says "opted out" unless the answer was yes. On an existing row a no is
  // stored and a yes changes nothing: the address is not verified, so anyone
  // could otherwise sign a person up again who has opted out.
  const now = Date.now();
  await env.HEALTH_DB.prepare(
    "INSERT INTO chatbot_leads (email, source, consented_at, last_seen_at, sessions_count, marketing_opt_out) " +
    "VALUES (?, 'chatbot', ?, ?, 1, ?) " +
    "ON CONFLICT(email) DO UPDATE SET " +
    "  last_seen_at = excluded.last_seen_at, " +
    "  sessions_count = sessions_count + 1, " +
    "  marketing_opt_out = CASE WHEN ? THEN 1 ELSE marketing_opt_out END"
  ).bind(email, now, now, marketing === true ? 0 : 1, marketing === false ? 1 : 0).run();

  // The same words whatever was stored: the answer must not tell a stranger
  // whether an address is known here or has opted out.
  return json({ success: true, message: "Email address saved." });
}

export async function handleChatbotMessage(request, env) {
  if (!env.AI)         return json({ success: false, error: "Workers AI binding unavailable" }, 503);
  if (!env.DEFI_CACHE) return json({ success: false, error: "KV binding DEFI_CACHE unavailable" }, 503);

  let payload;
  try { payload = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }

  const sessionId = String((payload && payload.sessionId) || "").trim();
  const message   = String((payload && payload.message)   || "").trim();
  const email     = String((payload && payload.email)     || "").trim().toLowerCase();

  if (!/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) {
    return json({ success: false, error: "sessionId required (8–64 chars, alphanumeric/_-)" }, 400);
  }
  if (!message)                                 return json({ success: false, error: "message required" }, 400);
  if (message.length > CHAT_USER_MSG_MAX_LEN)   return json({ success: false, error: "message too long" }, 413);

  const kvKey = "chatbot:" + sessionId;
  // The same message sent again, because its answer never arrived, gets that answer.
  const messageId = /^[A-Za-z0-9_-]{8,64}$/.test(payload.messageId || "") ? payload.messageId : "";
  const lastKey = kvKey + ":last";
  if (messageId) {
    const last = await env.DEFI_CACHE.get(lastKey, "json").catch(() => null);
    if (last && last.id === messageId) return json(last.answer);
  }
  let history = [];
  try {
    const raw = await env.DEFI_CACHE.get(kvKey, { type: "json" });
    if (Array.isArray(raw)) history = raw;
  } catch (_) { history = []; }

  history.push({ role: "user", content: message });
  // Trim to most recent N turns so the prompt never blows past context.
  if (history.length > CHAT_HISTORY_TURNS_MAX) {
    history = history.slice(history.length - CHAT_HISTORY_TURNS_MAX);
  }

  let replyText = "";
  try {
    const aiResponse = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
      messages: [{ role: "system", content: CHAT_SYSTEM_PROMPT }].concat(history),
      max_tokens: 1200,
      temperature: 0.7,
    });
    replyText = (aiResponse && (aiResponse.response || aiResponse.result || aiResponse)) || "";
    if (typeof replyText !== "string") replyText = String(replyText || "");
    replyText = replyText.trim();
  } catch (e) {
    return json(errorBody("chatbot", e, "AI call failed"), 502);
  }

  if (!replyText) {
    return json({ success: false, error: "AI returned an empty response — please try again." }, 502);
  }

  history.push({ role: "assistant", content: replyText });
  try { await env.DEFI_CACHE.put(kvKey, JSON.stringify(history), { expirationTtl: CHAT_KV_TTL_SECONDS }); }
  catch (_) { /* non-fatal: chat continues without persistence */ }

  const finalReport = chatExtractFinalReport(replyText);

  // If we have both a finalReport AND a known email, persist the final risk
  // profile to the lead row so the admin view shows their last classification.
  if (finalReport && email && chatIsEmail(email) && env.HEALTH_DB) {
    try {
      await env.HEALTH_DB.prepare(
        "UPDATE chatbot_leads SET last_risk_profile = ?, last_seen_at = ? WHERE email = ?"
      ).bind(finalReport.riskProfile, Date.now(), email).run();
    } catch (_) { /* non-fatal */ }
  }

  // If we sent back a final report we also wipe the KV history so a follow-up
  // "start over" doesn't accidentally splice the old transcript in.
  if (finalReport) {
    try { await env.DEFI_CACHE.delete(kvKey); } catch (_) {}
  }

  const answer = { success: true, reply: replyText, finalReport: finalReport };
  if (messageId) await env.DEFI_CACHE.put(lastKey, JSON.stringify({ id: messageId, answer }), { expirationTtl: CHAT_REPEAT_TTL_SECONDS }).catch(() => {});
  return json(answer);
}
