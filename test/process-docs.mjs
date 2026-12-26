/* The working rules agree with the repository, and no change adds a large file (#1727).
 * The size check runs in a temporary git repository.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readIndex } from "../scripts/contract-index.mjs";
import { largeAdditions, readAllowlist } from "../scripts/file-size-check.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)}`); };

/* ---------- CLAUDE.md ---------- */
const claude = read("CLAUDE.md");
const shared = readIndex(root).shared_files.map((s) => s.path);
const listed = (text) => [...(/<!-- shared-paths:start -->([\s\S]*?)<!-- shared-paths:end -->/.exec(text)?.[1] ?? "").matchAll(/^- `([^`]+)`$/gm)].map((m) => m[1]);
const differs = (text) => { const l = listed(text); return [...shared.filter((p) => !l.includes(p)).map((p) => "missing " + p), ...l.filter((p) => !shared.includes(p)).map((p) => "not shared " + p)]; };
const sessionNumbers = (text) => text.match(/\bS\d{2}[A-Z]?\b|\bDFS-\d+|\bsession\s+#?\d+/gi) || [];

check("CLAUDE.md has fewer than 160 lines", claude.trimEnd().split("\n").length < 160, claude.split("\n").length);
check(`it lists the ${shared.length} shared paths of the contract index, and no other`, shared.length > 0 && differs(claude).length === 0, differs(claude));
check("it names no session number", sessionNumbers(claude).length === 0, sessionNumbers(claude));
check("a missing shared path is reported", JSON.stringify(differs(claude.replace("- `migrations/`\n", ""))) === '["missing migrations/"]');
check("a path that is not shared is reported", JSON.stringify(differs(claude.replace("- `migrations/`\n", "- `migrations/`\n- `assets/`\n"))) === '["not shared assets/"]');
check("a session number is reported in each form", ["Ask S03 first", "Ask S07B", "Ask session 3", "DFS-20261226-S01"].every((s) => sessionNumbers(`${claude}\n${s}\n`).length > 0));

/* ---------- links ---------- */
const docs = ["CLAUDE.md", "docs/process/coordination.md", "docs/STATUS.md", "docs/README.md"];
const broken = docs.flatMap((f) => [...read(f).matchAll(/\]\(([^)#\s]+)[^)]*\)/g)].map((m) => m[1]).filter((l) => !/^https?:/.test(l) && !fs.existsSync(path.join(root, path.dirname(f), l))).map((l) => `${f}: ${l}`));
check("every link to a file in the four documents works", broken.length === 0, broken);
const files = [...claude.matchAll(/`((?:docs|scripts|test|\.github)\/[\w./-]+\.\w+)`/g)].map((m) => m[1]).filter((f) => !fs.existsSync(path.join(root, f)));
check("every file that CLAUDE.md names exists", files.length === 0, files);

/* ---------- size check ---------- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "file-size-"));
try {
  const git = (...a) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: tmp, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const put = (f, kb, fill) => { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), fill.repeat(kb * 1024)); };
  const commit = (m) => { git("add", "-A"); git("commit", "-qm", m); return git("rev-parse", "HEAD"); };
  git("init", "-q");
  put("old.bin", 400, "a");
  const base = commit("base");
  const cli = (...a) => spawnSync(process.execPath, [path.join(root, "scripts/file-size-check.mjs"), ...a], { cwd: tmp, encoding: "utf8" });

  put("old.bin", 500, "b"); put("docs/limit.txt", 300, "c");
  commit("small");
  check("a file already on the base, and an added file of exactly 300 KB, pass", largeAdditions(tmp, base).length === 0 && cli("--base", base).status === 0, largeAdditions(tmp, base));

  const big = "docs/handoffs/2026-01-01/log é.txt";
  put(big, 400, "d");
  commit("large");
  const found = largeAdditions(tmp, base), run = cli("--base", base);
  check("an added 400 KB handoff fails, with its path and size", found.length === 1 && found[0].path === big && found[0].kb === 400 && run.status === 1 && run.stdout.includes(`${big}: 400 KB`), { found, out: run.stdout });
  check("the same file on the allow-list passes", largeAdditions(tmp, base, readAllowlist({ entries: [{ path: big, reason: "synthetic exception" }] })).length === 0);

  const later = git("rev-parse", "HEAD");
  git("mv", big, "docs/moved.txt"); commit("move");
  check("a renamed file is not an added one", largeAdditions(tmp, later).length === 0, largeAdditions(tmp, later));
  check("an unknown base or a missing argument is an error, never a pass", cli("--base", "no-such-ref").status === 2 && cli().status === 2 && cli("--base", "").status === 2);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
const refused = (raw) => { try { readAllowlist(raw); return false; } catch { return true; } };
check("an allow-list entry without a reason or a path is refused", refused({ entries: [{ path: "a.bin" }] }) && refused({ entries: [{ reason: "a long enough reason" }] }) && refused({}));
check("the committed allow-list is valid", !refused(JSON.parse(read("scripts/file-size-allowlist.json"))));

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} process-docs checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
