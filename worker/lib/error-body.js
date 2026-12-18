// Error bodies that keep exception text out of responses (CWE-209, S17).
//
// A handler's catch returns a fixed, caller-facing message. The exception's
// own text (database driver messages with table and column names, upstream
// API errors, stack details) goes only to the server log, tagged with where it
// happened. test/error-exposure.mjs fails if a handler puts exception text in
// a response again.
//
//   catch (e) { return json(errorBody("watchlist get", e, "DB read failed"), 500); }

export function errorBody(tag, e, message) {
  console.error(`[${tag}]`, e && e.message ? e.message : e);
  return { success: false, error: message };
}
