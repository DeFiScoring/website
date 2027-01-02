// The request on the page as curl, JavaScript and Python (#1883). Address and
// key come from the environment: no host is decided, and a key in code leaks.
const sh = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

export const LANGUAGES = Object.freeze({ curl: "curl", js: "JavaScript", python: "Python" });
export function snippet(language, { path, body = null }) {
  const json = body && JSON.stringify(body);
  if (language === "curl") {
    return [`curl --fail-with-body "$HISTORY_URL"${sh(path)}`, `  -H "Authorization: Bearer $HISTORY_KEY"`, `  -H "Idempotency-Key: $(uuidgen)"`, ...(json ? [`  -H "Content-Type: application/json"`, `  -d ${sh(json)}`] : [])].join(" \\\n");
  }
  if (language === "js") {
    return `const key = crypto.randomUUID(); // keep it: a repeat with the same key is not charged twice
const response = await fetch(process.env.HISTORY_URL + ${JSON.stringify(path)}, {${body ? '\n  method: "POST",' : ""}
  headers: { Authorization: "Bearer " + process.env.HISTORY_KEY, "Idempotency-Key": key${body ? ', "Content-Type": "application/json"' : ""} },${body ? `\n  body: JSON.stringify(${json}),` : ""}
});
const answer = await response.json();
if (answer.error) throw new Error(JSON.stringify(answer.error)); // unknown, not empty
console.log(${body ? "answer.result" : "answer.data, answer.meta.usage"});`;
  }
  return `import json, os, urllib.error, urllib.request, uuid

key = str(uuid.uuid4())  # keep it: a repeat with the same key is not charged twice
request = urllib.request.Request(
    os.environ["HISTORY_URL"] + ${JSON.stringify(path)},${body ? `\n    data=json.dumps(json.loads(${JSON.stringify(json)})).encode(),` : ""}
    headers={"Authorization": "Bearer " + os.environ["HISTORY_KEY"], "Idempotency-Key": key${body ? ', "Content-Type": "application/json"' : ""}},
)
try:
    with urllib.request.urlopen(request) as response:
        answer = json.load(response)
except urllib.error.HTTPError as refusal:
    answer = json.load(refusal)
if "error" in answer:
    raise SystemExit(answer["error"])  # unknown, not empty
print(${body ? 'answer["result"]' : 'answer["data"], answer["meta"]["usage"]'})`;
}
