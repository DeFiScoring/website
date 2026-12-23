// worker/lib/schema-window.js
// ----------------------------------------------------------------------------
// Reads that must keep answering between a deploy and its migrations (#82).
//
// A release can serve on a D1 schema older than its own: the readiness gate
// only reports while it has no attestation, and a rollback never touches D1
// (docs/release-publisher.md sections 6 and 7). A read that names a column
// from a later migration then fails with "no such column".
//
// allWithOptionalColumns() runs the read as written. Only when D1 answers
// that one of the *listed* columns does not exist does it run once more with
// the missing columns selected as NULL. NULL is the true value there: a
// column that does not exist has recorded nothing. A missing column that is
// not listed, and every other error, is thrown unchanged.
// ----------------------------------------------------------------------------

const MISSING = /no such column: (?:\w+\.)?(\w+)/i;

/**
 * @param {(col: (name: string) => string) => Promise<any>} read builds and
 *   runs the query; it writes every optional column through `col`.
 * @param {string[]} optional columns added by a later migration.
 * @returns {Promise<{ result: any, missing: string[] }>}
 */
export async function allWithOptionalColumns(read, optional) {
  const missing = new Set();
  // Each pass learns one missing column, so it ends after optional.length + 1.
  for (;;) {
    try {
      return { result: await read((name) => (missing.has(name) ? `NULL AS ${name}` : name)), missing: [...missing] };
    } catch (e) {
      const name = MISSING.exec(String((e && e.message) || e))?.[1];
      if (!name || !optional.includes(name) || missing.has(name)) throw e;
      missing.add(name);
    }
  }
}
