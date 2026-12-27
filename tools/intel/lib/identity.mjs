// One rule for comparing identities in the evaluation and admission tools.
//
// A name is plain ASCII, with single spaces at most ("Jane Doe", "tool[bot]").
// Anything else (an object, an empty string, a look-alike or accented letter, an
// invisible character) is refused rather than compared, because two spellings of
// one name would read as two people. Case is ignored. Pure.
const NAME = /^(?=.{1,200}$)[A-Za-z0-9][A-Za-z0-9._:@/+()[\]-]*(?: [A-Za-z0-9._:@/+()[\]-]+)*$/;
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/;

export const isName = (x) => typeof x === "string" && NAME.test(x);
/** The stricter form, one word, for tools that ask for an identifier. */
export const isActor = (x) => typeof x === "string" && ACTOR.test(x);
// What a name says beside who it is: a kind, role or service in front, a version or
// mail domain behind, the account number of a GitHub noreply address, and the
// mark of an app account.
const KIND = /^(?:(?:model|specialist|agent|bot|app|service|svc|user|human|person|github|gh|gitlab|email|mailto|reviewer|approver|submitter|author|owner|operator|evaluator|verifier|processor|collector|release|sync|steward):)+/;
const NOREPLY = /^\d+\+([^@]+)@users\.noreply\.github\.com$/;
const bare = (x) => x.toLowerCase().replace(KIND, "").replace(NOREPLY, "$1").replace(/(?:\+[^@]*)?@.*$/, "").replace(/\[bot\]$/, "");
/**
 * True when both may be the same party, and also when either is not a name at
 * all. `agent@v1` and `agent@v2`, `jane` and `github:jane`, or `jane` and a mail
 * address that starts with `jane@` are one party. This is for refusing: two people who share
 * the part before the @ are refused too, and need names that differ there. To
 * check that two records name one identity, use sameName().
 */
export const sameActor = (a, b) => !isName(a) || !isName(b) || !bare(a) || !bare(b) || bare(a) === bare(b);
/** True when both are names, and the same one apart from case. For binding, never for independence. */
export const sameName = (a, b) => isName(a) && isName(b) && a.toLowerCase() === b.toLowerCase();

/**
 * True when `actor` is the assessed subject under any of its names: with or
 * without its kind, and in any version. `coder`, `coder@v2` and
 * `specialist:coder` are all the subject `specialist:coder@v3`.
 */
export const isSubject = (actor, subject) => !isActor(actor) || !isActor(subject) || bare(actor) === bare(subject);
