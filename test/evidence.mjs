/* Credential-free request identity (#194).
 *
 * The evidence taxonomy itself landed on main (worker/lib/evidence.js,
 * test/evidence-types.mjs). This suite covers the additive piece from the
 * parallel #194 branch: a normalized request identity with secrets stripped,
 * used as an evidence locator and as a key for replay datasets.
 */
import {
  requestIdentity, identityKey, identityHash, findCredential, findCredentialDeep, REDACTED,
} from "../worker/lib/request-identity.js";
import { LICENCE_CLASSES, COMMITTABLE_LICENCE_CLASSES, licenceClassOf, isCommittable } from "../worker/lib/licence-class.js";
import { STORAGE_CLASS_FOR_LICENCE } from "../validation/lib/pit-archive.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

check("a vendor-prefixed key name is redacted in identities",
  !identityKey(requestIdentity("https://pro-api.example.invalid/p?ids=a&x_cg_pro_api_key=SECRET123")).includes("SECRET123"));
check("a 0x-hex value under a secret-looking name is not a credential",
  !findCredentialDeep({ token: "0x" + "fe".repeat(20) }) && !!findCredentialDeep({ token: "abcdef123456" }));
check("a field named key is scanned by content, not condemned by name",
  !findCredentialDeep({ key: "GET host.invalid/p?apikey=[redacted]" }) && !!findCredentialDeep({ key: "GET host.invalid/p?apikey=REAL123" }));

for (const [s, expected] of [
  ["https://eth-mainnet.g.alchemy.com/v2/abcDEF123456", "alchemy_path_key"],
  ["https://eth-mainnet.g.alchemy.com/v2/[redacted]", null],
  ["https://api.example.invalid/x?apikey=SECRET123", "secret_param"],
  ["https://api.example.invalid/x?apikey=[redacted]", null],
  ["Bearer abcdefghijklmnop", "bearer"],
  ["https://u:p@host.invalid/", "basic_auth_userinfo"],
  ["sk_live_abcdefghijk", "stripe_key"],
  ["0x" + "ab".repeat(32), null],
  ["https://api.example.invalid/x?x_cg_pro_api_key=SECRET123", "secret_param"],
  ["https://api.example.invalid/x?refresh_token=SECRET123", "secret_param"],
]) {
  check(`findCredential(${JSON.stringify(s).slice(0, 48)}) = ${expected}`, findCredential(s) === expected, findCredential(s));
}

{
  const a = requestIdentity({
    url: "https://eth-mainnet.g.alchemy.com/v2/FAKEKEY0000000000000000000000000?b=2&a=1",
    method: "post",
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "eth_call", params: [{ to: "0xabc", data: "0x01" }, "latest"] }),
  });
  const key = identityKey(a);
  check("identity: Alchemy key in the path is redacted", a.path === `/v2/${REDACTED}` && !key.includes("FAKEKEY"), a);
  check("identity: query sorted and method upper-cased", a.method === "POST" && a.query[0][0] === "a", a);
  check("identity: JSON-RPC id is not part of identity", !("id" in a.body), a.body);
  const b = requestIdentity({
    url: "https://eth-mainnet.g.alchemy.com/v2/OTHERKEY000000000000000000000000?a=1&b=2", method: "POST",
    body: { params: [{ data: "0x01", to: "0xabc" }, "latest"], method: "eth_call", id: 99, jsonrpc: "2.0" },
  });
  check("identity: same request under another key and id has the same key", identityKey(b) === key, [identityKey(b), key]);
  const c = requestIdentity("https://api.etherscan.io/v2/api?chainid=1&apikey=REALKEY&module=account&action=balance");
  check("identity: Etherscan apikey redacted", !identityKey(c).includes("REALKEY") && identityKey(c).includes("apikey=" + REDACTED), identityKey(c));
  check("identity key has no credential", !findCredential(identityKey(c)) && !findCredential(key), [identityKey(c), key]);
  const h1 = await identityHash(a), h2 = await identityHash(b);
  check("identity hash is stable and prefixed", h1 === h2 && /^rid:[0-9a-f]{16}$/.test(h1), [h1, h2]);
  const d = requestIdentity("https://user:pass@host.invalid/p");
  check("identity: userinfo dropped", !identityKey(d).includes("pass"), identityKey(d));
}

/* ---------- provisional licence classes ---------- */
check("five licence classes", Object.keys(LICENCE_CLASSES).length === 5, Object.keys(LICENCE_CLASSES));
check("committable classes are a subset of the classes", COMMITTABLE_LICENCE_CLASSES.every((c) => c in LICENCE_CLASSES));
check("restricted and unknown are never committable", !isCommittable("vendor_terms_restricted") && !isCommittable("unknown"));
check("an unrecognised class falls back to unknown (restricted)", licenceClassOf("cc0-ish") === "unknown" && !isCommittable("cc0-ish") && !isCommittable(undefined));
check("pit-archive maps exactly these licence classes",
  JSON.stringify(Object.keys(STORAGE_CLASS_FOR_LICENCE).sort()) === JSON.stringify(Object.keys(LICENCE_CLASSES).sort()), Object.keys(STORAGE_CLASS_FOR_LICENCE));
check("pit-archive never keeps values for non-committable classes",
  Object.keys(LICENCE_CLASSES).filter((c) => !isCommittable(c)).every((c) => STORAGE_CLASS_FOR_LICENCE[c] === "hash_only"));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
