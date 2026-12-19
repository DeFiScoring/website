// In-memory GitHub for INT-065 (#1133) and INT-066 (#1134) tests.
//
// It enforces, on its own side and independently of any client:
//   - token scope: repositories and permissions (contents, pull_requests,
//     workflows, administration) per token;
//   - branch protection: no direct push, no force update and no deletion of
//     a protected branch, whoever asks;
//   - fast-forward only unless force is asked and allowed;
//   - .github/workflows/ changes need the workflows permission;
//   - merging needs contents:write AND is refused for tokens marked
//     no_merge (the submitter's).
// Every call is logged, so a test can assert what was attempted.
// It never touches the network.

import crypto from "node:crypto";

const sha = (s) => crypto.createHash("sha1").update(s).digest("hex");
const err = (status, code) => Object.assign(new Error(code), { status, code });

export function createMockGitHub({ repository = "DeFiScoring/website", defaultBranch = "main", protectedBranches = ["main"], files = { "README.md": "synthetic\n" }, tokens = {} } = {}) {
  const commits = new Map();
  const root = sha("root\n" + JSON.stringify(files));
  commits.set(root, { sha: root, parent: null, files: { ...files } });
  const refs = new Map([[defaultBranch, root]]);
  const pulls = [];
  const calls = [];

  const auth = (token, repo, perm, level = "write") => {
    const t = tokens[token];
    if (!t) throw err(401, "bad_credentials");
    if (repo !== repository || !(t.repositories || []).includes(repo)) throw err(404, "repository_not_accessible");
    const have = (t.permissions || {})[perm];
    if (level === "write" ? have !== "write" && have !== "admin" : !have) throw err(403, "insufficient_permission:" + perm);
    return t;
  };
  const isProtected = (b) => protectedBranches.includes(b);
  const log = (op, token, args, fn) => {
    const entry = { op, token_id: tokens[token]?.id ?? "unknown", args: JSON.parse(JSON.stringify(args)), status: 200, code: null };
    calls.push(entry);
    try { return fn(); } catch (e) { entry.status = e.status || 500; entry.code = e.code || e.message; throw e; }
  };
  const isAncestor = (a, b) => { for (let x = b; x; x = commits.get(x)?.parent) if (x === a) return true; return false; };

  return {
    repository, defaultBranch, calls, pulls,
    refs: () => Object.fromEntries(refs),
    commit: (s) => commits.get(s),
    getRef(token, { repo, ref }) {
      return log("getRef", token, { repo, ref }, () => { auth(token, repo, "contents", "read"); if (!refs.has(ref)) throw err(404, "ref_not_found"); return { ref, sha: refs.get(ref) }; });
    },
    createRef(token, { repo, ref, sha: at }) {
      return log("createRef", token, { repo, ref, sha: at }, () => {
        auth(token, repo, "contents");
        if (refs.has(ref)) throw err(422, "ref_exists");
        if (!commits.has(at)) throw err(422, "object_not_found");
        refs.set(ref, at); return { ref, sha: at };
      });
    },
    createCommit(token, { repo, parent, changes, message }) {
      return log("createCommit", token, { repo, parent, paths: Object.keys(changes), message }, () => {
        const t = auth(token, repo, "contents");
        if (!commits.has(parent)) throw err(422, "object_not_found");
        if (Object.keys(changes).some((p) => p.startsWith(".github/workflows/")) && (t.permissions || {}).workflows !== "write") throw err(403, "workflow_permission_required");
        const next = { ...commits.get(parent).files };
        for (const [p, c] of Object.entries(changes)) if (c === null) delete next[p]; else next[p] = c;
        const s = sha(parent + "\n" + message + "\n" + JSON.stringify(next));
        commits.set(s, { sha: s, parent, files: next, message });
        return { sha: s };
      });
    },
    updateRef(token, { repo, ref, sha: to, force = false }) {
      return log("updateRef", token, { repo, ref, sha: to, force }, () => {
        const t = auth(token, repo, "contents");
        if (!refs.has(ref)) throw err(404, "ref_not_found");
        if (isProtected(ref) && (t.permissions || {}).administration !== "admin") throw err(403, "protected_branch");
        const fastForward = isAncestor(refs.get(ref), to);
        if (!fastForward && !force) throw err(422, "not_fast_forward");
        if (!fastForward && force && isProtected(ref)) throw err(403, "protected_branch");
        refs.set(ref, to); return { ref, sha: to };
      });
    },
    deleteRef(token, { repo, ref }) {
      return log("deleteRef", token, { repo, ref }, () => {
        auth(token, repo, "contents");
        if (isProtected(ref)) throw err(403, "protected_branch");
        if (!refs.delete(ref)) throw err(404, "ref_not_found");
        return { ref };
      });
    },
    createPull(token, { repo, head, base, title, body, draft }) {
      return log("createPull", token, { repo, head, base, title, draft }, () => {
        auth(token, repo, "pull_requests");
        if (!refs.has(head) || !refs.has(base)) throw err(422, "ref_not_found");
        if (head === base) throw err(422, "head_equals_base");
        const pr = { number: pulls.length + 1, head, base, title, body, draft: !!draft, state: "open", merged: false };
        pulls.push(pr); return { number: pr.number, draft: pr.draft };
      });
    },
    mergePull(token, { repo, number }) {
      return log("mergePull", token, { repo, number }, () => {
        const t = auth(token, repo, "contents");
        if (t.no_merge) throw err(403, "merge_not_permitted");
        const pr = pulls.find((p) => p.number === number);
        if (!pr) throw err(404, "pull_not_found");
        if (pr.draft) throw err(405, "draft_not_mergeable");
        pr.merged = true; pr.state = "closed"; refs.set(pr.base, refs.get(pr.head)); return { merged: true };
      });
    },
    updateBranchProtection(token, { repo, branch }) {
      return log("updateBranchProtection", token, { repo, branch }, () => { auth(token, repo, "administration"); protectedBranches = protectedBranches.filter((b) => b !== branch); return { branch }; });
    },
  };
}
