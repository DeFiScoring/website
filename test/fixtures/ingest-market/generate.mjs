// Generates test/fixtures/ingest-market/run-25.json (synthetic recorded responses, #162).
// Run: node test/fixtures/ingest-market/generate.mjs
import { writeFileSync } from "node:fs";
import { jsonFeedAdapter } from "../../../worker/lib/sources/json-feed.js";
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const id = (n) => "ast_" + ("0".repeat(24) + B32[(n >> 5) & 31] + B32[n & 31]).slice(-26);
const T = 1764590400; // 2025-12-01T12:00:00Z, unix seconds
const subjects = Array.from({ length: 25 }, (_, n) => ({
  subject_type: "asset", subject_id: id(n + 1),
  provider_ids: { "src:feed-a": `a-${String(n + 1).padStart(2, "0")}`, "src:feed-b": `b-${String(n + 1).padStart(2, "0")}` },
}));
const sources = [
  { source_id: "src:feed-a", base_url: "https://feed-a.example/v1", batch_size: 25 },
  { source_id: "src:feed-b", base_url: "https://feed-b.example/v1", batch_size: 10 },
];
const recorded = [];
for (const s of sources) {
  const ad = jsonFeedAdapter({ ...s, recorded: true, datasets: ["price", "supply:circulating"] });
  for (const ds of ad.datasets) for (let i = 0; i < subjects.length; i += s.batch_size) {
    const batch = subjects.slice(i, i + s.batch_size);
    const ids = batch.map((x) => x.provider_ids[s.source_id]);
    const data = batch.map((x, k) => {
      const n = i + k + 1, pid = x.provider_ids[s.source_id];
      // Prices are written as JSON numbers with more digits than a double holds on purpose.
      if (ds === "price") return `{"id":"${pid}","price":${n}.${"1234567890123456789".slice(0, (n % 9) + 10)},"currency":"usd","ts":${T - 60 * n}}`;
      return `{"id":"${pid}","amount":"${BigInt(n) * 10n ** 24n + 7n}","decimals":18,"definition":"circulating","ts":${T - 3600}}`;
    });
    recorded.push({ url: ad.request(ds, ids).url, status: 200, text: `{"data":[${data.join(",")}]}` });
  }
}
writeFileSync(new URL("./run-25.json", import.meta.url), JSON.stringify({
  note: "Synthetic recorded responses for #162. No vendor, no real asset. Regenerate with test/fixtures/ingest-market/generate.mjs only if the json-feed-v1 shape changes.",
  observed_base_unix_s: T, sources, subjects, recorded,
}, null, 1) + "\n");
console.log(recorded.length, "responses");
