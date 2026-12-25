## Unreleased — Unused theme files removed, more colours from tokens (#1421)

- **Removed** (part of #533): 22 stylesheets under `assets/css/color/` and `assets/css/font/`, left over from a site template. No page, script or stylesheet used them, but they were published. Two of them loaded fonts from another host.
- **Changed:** 16 colour and number-style values in the footer, landing, pricing and score breakdown styles come from the shared tokens. Pages look the same.
- **Added:** a check in `test/design-tokens.mjs` that every stylesheet is used somewhere.
