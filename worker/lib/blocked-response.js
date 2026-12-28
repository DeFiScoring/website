// The answer to a request the screening in worker/index.js refuses. A person who
// opened a page gets a page; everyone else gets JSON. Both say the same and no
// more: not why, not which address, and not that there is a list.

const MESSAGE = "Request blocked.";

// Stands alone: no script, no other file, and nothing taken from the request.
// The colours are the dark theme's (docs/design/tokens.json).
const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${MESSAGE.slice(0, -1)} | DeFi Scoring</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-content: center; justify-items: center; padding: 24px; box-sizing: border-box;
    background: #0a0a0a; color: #e8e8f0; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; text-align: center; }
  p { margin: 0 0 24px; font-size: 16px; color: #8b8b99; }
  h1 { margin: 0 0 24px; font-size: 28px; line-height: 1.25; }
  a { display: inline-flex; align-items: center; min-height: 44px; padding: 0 20px; border: 1px solid; border-radius: 8px; color: #00f5ff; font-weight: 600; text-decoration: none; }
  a:hover { text-decoration: underline; }
  a:focus-visible { outline: 2px solid; outline-offset: 3px; }
</style>
</head>
<body>
<main>
<p>DeFi Scoring</p>
<h1>${MESSAGE}</h1>
<a href="/">Go to the start page</a>
</main>
</body>
</html>
`;

/** A browser opening a page: a GET outside /api/ that takes HTML. */
function opensPage(request) {
  return request.method === "GET" && !new URL(request.url).pathname.startsWith("/api/") &&
    (request.headers.get("Accept") || "").toLowerCase().includes("text/html");
}

export function blockedResponse(request) {
  if (opensPage(request)) {
    return new Response(PAGE, { status: 403, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }
  return new Response(
    JSON.stringify({ success: false, error: MESSAGE }),
    { status: 403, headers: { "Content-Type": "application/json" } }
  );
}
