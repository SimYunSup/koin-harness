#!/usr/bin/bash
# Run from a verified koin-harness checkout on the existing Rocky Desktop runner.
set -euo pipefail
umask 077
here=$(cd -- "$(dirname -- "$0")" && pwd)
qa="$HOME/.local/share/koin-stage-qa"
runner="$HOME/.local/share/koin-issue-executor"
publisher="$qa/checkout/packages/autofix/src"
[[ -s "$runner/issue.token" && -x "$qa/bun" && -d "$qa/github" && -f "$publisher/verify.mjs" ]]
exec 8>"$qa/release.lock" 7>"$qa/fix.lock" 9>"$runner/run.lock"
flock -w 60 8
flock -w 60 7
flock -w 60 9
stage=$(mktemp -d "$runner/install.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
for name in issue-executor.mjs issue-report.mjs issue-trace.mjs issue-replay.mjs stage-gh-pr.mjs; do
  install -m 600 "$here/../src/$name" "$stage/$name"
done
install -m 700 "$here/run-issues" "$stage/run-issues"
install -m 700 "$here/replay-issue" "$stage/replay-issue"
install -m 600 "$here/../../web/src/provider-replay.ts" "$stage/provider-replay.ts"
install -m 700 "$here/../../web/ops/fix-findings.py" "$stage/fix-findings"
crontab -l > "$stage/current"
awk '!/# koin-(issue-executor|provider-fixes)$/ { print }' "$stage/current" > "$stage/next"
cat >> "$stage/next" <<'CRON'
* * * * * $HOME/.local/share/koin-issue-executor/run-issues > $HOME/.local/share/koin-issue-executor/last-run.log 2>&1 # koin-issue-executor
5 * * * * /usr/bin/flock -n $HOME/.local/share/koin-stage-qa/fix.lock $HOME/.local/share/koin-stage-qa/fix-findings --provider-issues >> $HOME/.local/share/koin-issue-executor/fixes.log 2>&1 # koin-provider-fixes
CRON
mv -fT -- "$stage/provider-replay.ts" "$qa/checkout/packages/web/src/provider-replay.ts"
for name in issue-report.mjs issue-trace.mjs issue-replay.mjs replay-issue issue-executor.mjs run-issues; do
  mv -fT -- "$stage/$name" "$runner/$name"
done
mv -fT -- "$stage/stage-gh-pr.mjs" "$publisher/stage-gh-pr.mjs"
mv -fT -- "$stage/fix-findings" "$qa/fix-findings"
if ! cmp -s "$stage/current" "$stage/next"; then
  crontab -l | cmp - "$stage/current"
  crontab "$stage/next"
fi
