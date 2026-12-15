#!/usr/bin/env node
// External completion heartbeat (#573). Never log the secret URL or errors
// from fetch: either can contain the service's bearer token.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

export async function pingHeartbeat({ url, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!url) return { state: "unconfigured" };
  try {
    const endpoint = new URL(url);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash) {
      return { state: "failed", reason: "heartbeat requires an HTTPS URL without userinfo or fragment" };
    }
    const response = await fetchImpl(endpoint.href, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
    return response.ok ? { state: "sent" } : { state: "failed", reason: "heartbeat service returned a non-success status" };
  } catch {
    return { state: "failed", reason: "heartbeat request failed or timed out" };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const result = await pingHeartbeat({ url: process.env.ATTEST_HEARTBEAT_URL });
  if (result.state === "unconfigured") {
    console.log("::warning::ATTEST_HEARTBEAT_URL is unset; independent heartbeat setup and missed-ping rehearsal are pending (#573)");
  } else if (result.state === "failed") {
    console.error(`::error::${result.reason}`);
    process.exitCode = 1;
  } else {
    console.log("External attestation completion heartbeat sent");
  }
}
