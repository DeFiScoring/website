import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compare, REQUIRED_ROUTES } from "../scripts/parity.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "parity-zones-"));
const a = path.join(tmp, "a"), b = path.join(tmp, "b");
let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (error) { failed++; console.error(`FAIL  ${name}: ${error.message}`); }
}
function write(dir, name, body) {
  const target = path.join(dir, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body);
}
try {
  for (const dir of [a, b]) for (const route of REQUIRED_ROUTES) write(dir, route, "same");
  function baseline() {
    for (const [dir, time] of [[a, "2026-12-15T17:00:00+03:00"], [b, "2026-12-15T14:01:00Z"]]) {
      write(dir, "feed.xml", `<feed><updated>${time}</updated></feed>`);
      write(dir, "sitemap.xml", `<urlset><url><loc>https://defiscoring.com/</loc><lastmod>${time}</lastmod></url></urlset>`);
      write(dir, "assets/data/protocols.json", JSON.stringify({ generated_at: time, as_of: "2026-12-01T00:00:00Z" }));
    }
  }
  baseline();
  check("named build timestamps accept numeric UTC offsets", () => assert.equal(compare(a, b).ok, true));
  check("other fields of generated JSON still differ", () => {
    write(b, "assets/data/protocols.json", JSON.stringify({ generated_at: "2026-12-15T14:01:00Z", as_of: "2026-12-08T00:00:00Z" }));
    assert.equal(compare(a, b).ok, false);
  });
  baseline();
  check("copied evidence timestamps with offsets still differ", () => {
    write(a, "assets/data/evidence.json", '{"as_of":"2026-12-01T00:00:00+03:00"}');
    write(b, "assets/data/evidence.json", '{"as_of":"2026-12-08T00:00:00+03:00"}');
    assert.equal(compare(a, b).ok, false);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
