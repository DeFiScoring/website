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
/** True when both are the same identity, and also when either is not a name at all. */
export const sameActor = (a, b) => !isName(a) || !isName(b) || a.toLowerCase() === b.toLowerCase();

const bare = (x) => x.toLowerCase().replace(/^(model|specialist):/, "").replace(/@.*$/, "");
/**
 * True when `actor` is the assessed subject under any of its names: with or
 * without its kind, and in any version. `coder`, `coder@v2` and
 * `specialist:coder` are all the subject `specialist:coder@v3`.
 */
export const isSubject = (actor, subject) => !isActor(actor) || !isActor(subject) || bare(actor) === bare(subject);
