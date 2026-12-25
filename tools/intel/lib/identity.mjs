// One rule for comparing identities in the evaluation and admission tools.
//
// An identity is a plain ASCII name. Anything else (an object, an empty string,
// a look-alike letter, an invisible character, a space) is refused rather than
// compared, because two spellings of one name would read as two people. Case is
// ignored. Pure.
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/;

export const isActor = (x) => typeof x === "string" && ACTOR.test(x);
/** True when both are the same identity, and also when either is not an identity at all. */
export const sameActor = (a, b) => !isActor(a) || !isActor(b) || a.toLowerCase() === b.toLowerCase();

const bare = (x) => x.toLowerCase().replace(/^(model|specialist):/, "").replace(/@.*$/, "");
/**
 * True when `actor` is the assessed subject under any of its names: with or
 * without its kind, and in any version. `coder`, `coder@v2` and
 * `specialist:coder` are all the subject `specialist:coder@v3`.
 */
export const isSubject = (actor, subject) => !isActor(actor) || !isActor(subject) || bare(actor) === bare(subject);
