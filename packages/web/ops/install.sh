#!/usr/bin/env bash
# Installs one koin-harness revision as the Rocky Desktop Stage QA runner.
# The runner checkout is a plain clone of this repository at REF; daily/run/publish-issues/fix-findings come
# from the same revision's packages/web/ops. The previous checkout and scripts are kept in release.* for rollback.
set -euo pipefail
umask 077

repo=https://github.com/SimYunSup/koin-harness.git
base="$HOME/.local/share/koin-stage-qa"
mode=${1:---check}
ref=${2:-main}
[[ $# -le 2 && ( $mode == --check || $mode == --activate ) && $ref =~ ^[A-Za-z0-9._/-]{1,100}$ ]] ||
  { echo 'usage: install.sh [--check|--activate] [REF]' >&2; exit 2; }
image=$(awk '/--workdir \/work / { print $3 }' "$base/run")
chrome=$(sed -n 's/.*--env CHROME_BIN=\([^ ]*\).*/\1/p' "$base/run")
[[ $image =~ ^mcr\.microsoft\.com/playwright@sha256:[0-9a-f]{64}$ && $chrome =~ ^/ms-playwright/[A-Za-z0-9._/-]+$ ]]
[[ -x "$base/daily" && -x "$base/run" && -x "$base/publish-issues" && -x "$base/fix-findings" ]]
# The web harness runs on Bun. The pinned image has none, so the runner keeps one binary beside the scripts.
[[ -x "$base/bun" ]] || { echo "Bun is missing: place the bun-linux-x64 binary at $base/bun" >&2; exit 1; }
exec 8>"$base/release.lock"
flock -n 8
stage=$(mktemp -d "$base/release.XXXXXX")
activated=0
cleanup() {
    local status=$?
    if (( ! activated )); then
        if [[ -d "$stage/previous-checkout" ]]; then
            if [[ -d "$base/checkout" ]]; then mv -- "$base/checkout" "$stage/failed-checkout"; fi
            mv -- "$stage/previous-checkout" "$base/checkout"
        fi
        for name in daily run publish-issues fix-findings; do
            if [[ -f "$stage/previous-$name" ]]; then mv -f -- "$stage/previous-$name" "$base/$name"; fi
        done
        rm -rf -- "$stage"
    fi
    return "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -- "$stage/checkout"
container=(/usr/bin/docker run --rm --pull never --read-only --cap-drop ALL --security-opt no-new-privileges
    --user "$(id -u):$(id -g)" --env HOME=/tmp --tmpfs /tmp:exec
    --mount "type=bind,src=$stage/checkout,dst=/work" --workdir /work)
# The host has no git or pnpm: clone and link inside the pinned image, then test with the network off.
"${container[@]}" --entrypoint /bin/sh "$image" -ec '
    git clone --quiet "$1" .
    git -c advice.detachedHead=false checkout --quiet --detach "$2"
    test -z "$(git status --porcelain)"
    # Links the workspace packages only; no install scripts, no dev tools.
    npx --yes pnpm@12.16.1 install --frozen-lockfile --prod --ignore-scripts >/dev/null
    test -z "$(git status --porcelain)"
    mkdir .runs
    printf "Prepared harness revision: "; git rev-parse HEAD
' clone "$repo" "$ref"
# The real-Chrome scenario (login gate vs dead link included) runs here too, under the runner's sandbox.
"${container[@]}" --network none --cap-add SYS_CHROOT --security-opt "seccomp=$base/chromium-seccomp.json" \
    --shm-size 256m --env "WEB_EXPLORE_TEST_CHROME=$chrome" \
    --mount "type=bind,src=$base/bun,dst=/opt/bun,readonly" --env BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    --entrypoint /bin/sh "$image" -ec '
    /opt/bun test packages/web/src
    node --test packages/workflow/src/security-review.test.mjs
'
python3 -B -m unittest discover -s "$stage/checkout/packages/web/ops" -p 'test_*.py'

install -m 700 -- "$stage/checkout/packages/web/ops/daily.sh" "$stage/daily"
install -m 700 -- "$stage/checkout/packages/web/ops/run.sh" "$stage/run"
install -m 700 -- "$stage/checkout/packages/web/ops/publish-issues.py" "$stage/publish-issues"
install -m 700 -- "$stage/checkout/packages/web/ops/fix-findings.py" "$stage/fix-findings"
python3 -B -c 'import ast, pathlib, sys; [ast.parse(pathlib.Path(p).read_text(encoding="utf-8")) for p in sys.argv[1:]]' "$stage/publish-issues" "$stage/fix-findings"
bash -n "$stage/daily"
bash -n "$stage/run"
bash -n "$stage/checkout/packages/web/ops/dev-replay.sh"

if [[ $mode == --activate ]]; then
    exec 9>"$base/run.lock"
    flock -n 9
    # fix-findings reads trusted scripts from the checkout; never swap it under a running attempt.
    exec 7>"$base/fix.lock"
    flock -n 7
    for name in daily run publish-issues fix-findings; do cp -p -- "$base/$name" "$stage/previous-$name"; done
    mv -- "$base/checkout" "$stage/previous-checkout"
    mv -- "$stage/checkout" "$base/checkout"
    for name in daily run publish-issues fix-findings; do mv -f -- "$stage/$name" "$base/$name"; done
    activated=1
    printf 'Activated daily, runner, publisher, fixer and explorer. Rollback files: %s\n' "$stage"
fi
