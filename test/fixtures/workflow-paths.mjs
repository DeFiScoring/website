// Synthetic workflow paths for tests that build throwaway file trees or
// scratch git repositories (test/dependabot-config.mjs,
// test/security-quality.mjs). These name workflows that exist only inside
// those fixtures, never in this repository's .github/workflows/.
//
// They live under test/fixtures/ because test/toolchain.mjs requires every
// .github/workflows/*.yml path named by a tracked file to exist, and skips
// test/fixtures/ (fixture data, not a claim of automation). Keep real
// workflow references out of this file.

/** A new workflow added by a synthetic PR or present in a synthetic tree. */
export const FIXTURE_WORKFLOW = ".github/workflows/x.yml";
/** A synthetic workflow that runs a Jekyll baseline build for parity. */
export const FIXTURE_JEKYLL_WORKFLOW = ".github/workflows/pages.yml";
