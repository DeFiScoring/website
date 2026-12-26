## Unreleased — Pull requests run the test suite once, not twice (#571)

- The Pages build no longer repeats `npm test` on a pull request that uploads
  nothing. The required checks already run the same suites on the same commit.
- It still runs them, and checks their evidence, before anything that can be
  uploaded: every push to `main`, and a pull request with the preview label.
