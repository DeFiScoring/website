import { errorBody } from "../lib/error-body.js";
import { CHAIN_IDS, etherscanCall } from "../lib/etherscan-legacy.js";
import { json } from "../lib/json-response.js";

/* ----------------------------- AI Auditor ---------------------------------- */

async function fetchSource(env, chainId, address) {
  const r = await etherscanCall(env, chainId, { module: "contract", action: "getsourcecode", address });
  if (!Array.isArray(r) || !r.length) return null;
  const item = r[0];
  let raw = item.SourceCode || "";
  if (!raw) return null;
  // Etherscan wraps multi-file projects in {{...}} (double braces) JSON. Unwrap if present.
  let files = null;
  if (raw.startsWith("{{") && raw.endsWith("}}")) {
    try {
      const parsed = JSON.parse(raw.slice(1, -1));
      if (parsed && parsed.sources) {
        files = Object.entries(parsed.sources).map(([path, v]) => ({ path, content: v.content || "" }));
      }
    } catch {}
  } else if (raw.startsWith("{") && raw.endsWith("}")) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.sources) {
        files = Object.entries(parsed.sources).map(([path, v]) => ({ path, content: v.content || "" }));
      }
    } catch {}
  }
  if (!files) files = [{ path: (item.ContractName || "Contract") + ".sol", content: raw }];
  return {
    address,
    chainId,
    contractName: item.ContractName || null,
    compilerVersion: item.CompilerVersion || null,
    optimizationUsed: item.OptimizationUsed === "1",
    proxy: item.Proxy === "1",
    implementation: item.Implementation || null,
    licenseType: item.LicenseType || null,
    files,
    totalChars: files.reduce((s, f) => s + f.content.length, 0),
  };
}

const RISK_KEYWORDS = /(onlyOwner|onlyAdmin|onlyGovernance|onlyOperator|require\s*\(\s*msg\.sender\s*==|constructor\s*\(|setFee|setOwner|setAdmin|setGovernance|setOracle|pause\s*\(|unpause\s*\(|upgrade\s*\(|upgradeTo|withdraw\s*\(|mint\s*\(|burn\s*\(|transfer\s*\(|transferFrom|selfdestruct|delegatecall|getPrice|latestAnswer|oracle|timelock|_authorizeUpgrade)/i;

function prioritizeCode(files, maxChars) {
  // Strategy:
  //   1. Always include first N chars of every file (pragma/imports/contract decl).
  //   2. Then for each file, extract every function/modifier whose body matches RISK_KEYWORDS.
  //   3. Concatenate with delimiters until we hit maxChars. Append "// ...truncated..." marker.
  const out = [];
  const headerLines = 30;
  let used = 0;
  for (const f of files) {
    if (used >= maxChars) break;
    const lines = f.content.split("\n");
    const header = lines.slice(0, headerLines).join("\n");
    let chunk = "// === FILE: " + f.path + " ===\n" + header + "\n";
    // Extract risk-relevant blocks: simple brace-balanced scan.
    const text = f.content;
    let i = 0;
    const matches = [];
    while (i < text.length && matches.length < 25) {
      const m = text.slice(i).match(RISK_KEYWORDS);
      if (!m) break;
      const matchStart = i + m.index;
      // Walk backward to find the start of the function/modifier signature.
      let start = text.lastIndexOf("\n", matchStart);
      // Walk back further if previous non-empty line is a modifier list.
      const sigStart = Math.max(0, start - 200);
      const block = extractBlock(text, matchStart);
      if (block) {
        matches.push(text.slice(sigStart, block.end));
        i = block.end;
      } else {
        i = matchStart + m[0].length;
      }
    }
    if (matches.length) {
      chunk += "\n// --- risk-relevant excerpts ---\n" + matches.join("\n\n") + "\n";
    }
    if (used + chunk.length > maxChars) {
      out.push(chunk.slice(0, maxChars - used) + "\n// ...truncated...");
      used = maxChars;
      break;
    }
    out.push(chunk);
    used += chunk.length;
  }
  return out.join("\n\n");
}

function extractBlock(text, fromIdx) {
  // Find first '{' at or after fromIdx, then walk to its matching '}'.
  const open = text.indexOf("{", fromIdx);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return { start: open, end: i + 1 }; }
  }
  return null;
}

const AUDIT_SYSTEM_PROMPT =
  "You are a Senior Smart Contract Auditor. Analyze the provided Solidity source. " +
  "Identify (1) Admin Privileges — can the deployer or any role steal/lock funds, change fees, mint freely, or pause withdrawals? " +
  "(2) Upgradeability — is the contract a proxy, is upgrade gated by a timelock, who controls _authorizeUpgrade? " +
  "(3) Oracle reliance — flash-loan-manipulable spot prices, single-source feeds, missing staleness checks. " +
  "Output ONLY valid JSON, no markdown fences, in this exact shape:\n" +
  "{\n" +
  "  \"safetyScore\": 0-100,\n" +
  "  \"summary\": \"3-sentence plain-English summary of the BIGGEST risk\",\n" +
  "  \"tags\": [\"#Centralized\" | \"#Upgradable\" | \"#Timelock\" | \"#NoTimelock\" | \"#OracleRisk\" | \"#FlashLoanRisk\" | \"#MintAuthority\" | \"#Pausable\" | \"#Renounced\" | \"#NoAudit\" | \"#ComplexLogic\"],\n" +
  "  \"adminPrivileges\": { \"score\": 0-100, \"finding\": \"one sentence\" },\n" +
  "  \"upgradeability\": { \"score\": 0-100, \"finding\": \"one sentence\" },\n" +
  "  \"oracleReliance\": { \"score\": 0-100, \"finding\": \"one sentence\" }\n" +
  "}\n" +
  "Lower scores = higher risk. Be concise and specific (cite function names where possible).";

export async function handleAudit(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }

  const address = body && body.address;
  const chainId = Number(body && body.chain_id) || 1;
  if (!address || !/^0x[a-fA-F0-9]{40}$/.test(address)) {
    return json({ success: false, error: "Valid contract address required" }, 400);
  }
  if (!CHAIN_IDS || !Object.values(CHAIN_IDS).includes(chainId)) {
    return json({ success: false, error: "Unsupported chain_id (use 1, 42161, or 137)" }, 400);
  }

  const cacheKey = "audit:v1:" + chainId + ":" + address.toLowerCase();
  if (env.DEFI_CACHE) {
    const hit = await env.DEFI_CACHE.get(cacheKey, "json");
    if (hit) return json({ ...hit, cached: true });
  }

  let primary;
  try { primary = await fetchSource(env, chainId, address); }
  catch (e) { return json(errorBody("audit source", e, "Source fetch failed"), 502); }
  if (!primary) {
    return json({ success: false, error: "Contract source not verified on Etherscan" }, 404);
  }

  // If proxy, also fetch the implementation source. Many real audits live there.
  let implementation = null;
  if (primary.proxy && primary.implementation && /^0x[a-fA-F0-9]{40}$/.test(primary.implementation)) {
    try { implementation = await fetchSource(env, chainId, primary.implementation); }
    catch (e) { console.warn("impl source fetch failed:", e.message); }
  }

  const maxChars = Number(env.AUDIT_MAX_SOURCE_CHARS || "28000");
  const sourceForLLM = implementation
    ? prioritizeCode([
        { path: "PROXY: " + (primary.contractName || "Proxy") + " @ " + primary.address, content: primary.files.map((f) => f.content).join("\n") },
        ...implementation.files.map((f) => ({ path: "IMPL: " + f.path, content: f.content })),
      ], maxChars)
    : prioritizeCode(primary.files, maxChars);

  let aiResponse;
  try {
    aiResponse = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
      messages: [
        { role: "system", content: AUDIT_SYSTEM_PROMPT },
        { role: "user", content:
            "Contract: " + (primary.contractName || "(unnamed)") +
            (primary.proxy ? " (proxy → " + primary.implementation + ")" : "") +
            "\nChain ID: " + chainId +
            "\nCompiler: " + (primary.compilerVersion || "?") +
            "\nLicense: " + (primary.licenseType || "?") +
            "\n\n--- SOURCE (prioritized excerpts) ---\n" + sourceForLLM,
        },
      ],
      max_tokens: 900,
      temperature: 0.3,
    });
  } catch (e) {
    return json(errorBody("audit", e, "AI call failed"), 502);
  }

  const raw = (aiResponse && (aiResponse.response || aiResponse)) || "";
  let report;
  try {
    const cleaned = String(raw).replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
    report = JSON.parse(cleaned);
    if (!report || typeof report !== "object" || Array.isArray(report)) throw new Error("not a JSON object");
  } catch {
    report = { safetyScore: null, summary: "The AI answer could not be read, so this contract was not reviewed. Try again.", tags: [], _raw: typeof raw === "string" ? raw.slice(0, 500) : null };
  }

  const payload = {
    success: true,
    contract: {
      address: primary.address.toLowerCase(),
      chain_id: chainId,
      name: primary.contractName,
      compiler: primary.compilerVersion,
      license: primary.licenseType,
      proxy: primary.proxy,
      implementation: primary.implementation || null,
      verified: true,
      source_total_chars: primary.totalChars + (implementation ? implementation.totalChars : 0),
      source_truncated: (primary.totalChars + (implementation ? implementation.totalChars : 0)) > maxChars,
    },
    audit: report,
    cached: false,
    timestamp: new Date().toISOString(),
  };

  if (env.DEFI_CACHE && report.safetyScore != null) {
    const ttl = Number(env.AUDIT_CACHE_TTL_SECONDS || "2592000");
    await env.DEFI_CACHE.put(cacheKey, JSON.stringify(payload), { expirationTtl: ttl });
  }
  return json(payload);
}
