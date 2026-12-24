## Unreleased — The welcome dialog keeps keyboard focus on links with a #section (#94)

- When someone opened the dashboard from a link ending in a `#section` and the page's later scripts were slow, the browser took keyboard focus out of the welcome dialog as the page finished loading. Focus now returns to the dialog's heading.
- `test/onboarding-a11y.cjs` holds a script back so this order happens every time, at three sizes.
