#!/bin/bash
# Runs browser suites sequentially; writes one log per suite and a summary TSV.
cd /home/user/website
EV=/tmp/claude-0/s/260967295606/scratchpad/ev/browser
ON=/tmp/claude-0/s/260967295606/scratchpad/site-research-on
mkdir -p $EV
: > $EV/summary.tsv
run() { name=$1; shift; start=$(date +%s); env "$@" > $EV/$name.log 2>&1; rc=$?; echo -e "$name\t$rc\t$(( $(date +%s)-start ))s\t$(grep -E '^[0-9]+/[0-9]+ passed|passed|failed' $EV/$name.log | tail -1)" >> $EV/summary.tsv; }
run onboarding node test/onboarding-a11y.cjs
run states node test/states-a11y.cjs
run chart-tables node test/chart-tables-a11y.cjs
run research-index node test/research-index-a11y.cjs
run research-asset node test/research-asset-a11y.cjs
run research-compare node test/research-compare-a11y.cjs
run research-export node test/research-export-a11y.cjs
run research-rating node test/research-rating-a11y.cjs
run access-state node test/access-state-a11y.cjs
run workerd-flow node test/workerd-flow.cjs
run google-signin node test/google-signin-e2e.cjs
run account-login node test/account-login-ui.cjs
run asset-watchlist node test/asset-watchlist-a11y.cjs
run threshold-rule node test/threshold-rule-a11y.cjs
run saved-views node test/saved-views-a11y.cjs
run portfolio-analysis node test/portfolio-analysis-a11y.cjs
run portfolio-import node test/portfolio-import-a11y.cjs
run reviewer-incident node test/reviewer-incident-a11y.cjs
run reviewer-report node test/reviewer-report-a11y.cjs
run registry-record node test/registry-record-a11y.cjs
run data-table node test/data-table-a11y.cjs
run admin-health node test/admin-health-ui.mjs
run journey-off node test/research-journey-a11y.cjs --expect-off
run journey-on SITE_DIR=$ON node test/research-journey-a11y.cjs
run onboarding-on SITE_DIR=$ON node test/onboarding-a11y.cjs
run access-state-on SITE_DIR=$ON node test/access-state-a11y.cjs
run journey-on-dist SITE_DIR=dist node test/research-journey-a11y.cjs --expect-off
echo DONE >> $EV/summary.tsv
