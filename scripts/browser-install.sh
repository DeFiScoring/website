#!/usr/bin/env bash
# Shared browser installation for every job that launches a browser (#579).
#
#   scripts/browser-install.sh [engine ...]     (default: chromium)
#
# Only the installation is retried: at most three attempts, one ::warning::
# per failed attempt, then exit 1. A browser CHECK is never run from here and
# must never be wrapped in a retry or continue-on-error; a failed assertion
# stays failed.
#
# Test seams (used by test/browser-env.mjs, offline):
#   BROWSER_INSTALL_CMD      command run per attempt (default: npx playwright install --with-deps)
#   BROWSER_INSTALL_BACKOFF  seconds per attempt number between attempts (default 15)
set -u
engines=("$@")
[ ${#engines[@]} -eq 0 ] && engines=(chromium)
for e in "${engines[@]}"; do
  case "$e" in chromium|firefox|webkit) ;; *) echo "::error::unknown engine \"$e\" (chromium, firefox, webkit)"; exit 2 ;; esac
done
cmd="${BROWSER_INSTALL_CMD:-npx playwright install --with-deps}"
backoff="${BROWSER_INSTALL_BACKOFF:-15}"
for i in 1 2 3; do
  # shellcheck disable=SC2086
  if $cmd "${engines[@]}"; then
    echo "browser install: ${engines[*]} installed on attempt $i"
    exit 0
  fi
  echo "::warning::browser install attempt $i of 3 failed (${engines[*]})"
  [ "$i" -lt 3 ] && sleep $((i * backoff))
done
echo "::error::browser install failed after 3 attempts (${engines[*]}); no browser check ran"
exit 1
