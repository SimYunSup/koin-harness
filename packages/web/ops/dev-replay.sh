#!/usr/bin/bash
# Only run development code from the current approved develop tip, never a ref supplied by a page.
set -euo pipefail
umask 077
base="$HOME/.local/share/koin-stage-qa"
[[ $1 =~ ^[a-z0-9-]{1,64}$ ]]
report="$base/reports/$1"
selection=$(python3 - "$report/result.json" <<'PY'
import json, re, sys
with open(sys.argv[1], encoding='utf-8') as f:
    report = json.load(f)
sha = report.get('appSha') or ''
if report.get('target') != 'https://stage.koreatech.in' or report.get('environment') != 'stage' or not re.fullmatch('[a-f0-9]{40}', sha):
    sys.exit()
indices = [str(i) for i, c in enumerate(report['candidates'], 1)
           if c.get('signature') == 'uncaught-error-reported' and c.get('status') == 'reproduced' and c.get('replay') == 'matched'
           and any(re.search(r'Minified React error #418\b|Hydration failed', e.get('message', '')) for e in c.get('errors', []))]
if indices and report['access'] in ('anonymous', 'authenticated'):
    print(sha, report['access'], *indices)
PY
)
[[ -n $selection ]] || exit 0
read -r sha access numbers <<< "$selection"
image=$(awk '/--workdir \/work / { print $3 }' "$base/run")
chrome=$(sed -n 's/.*--env CHROME_BIN=\([^ ]*\).*/\1/p' "$base/run")
[[ $image =~ ^mcr\.microsoft\.com/playwright@sha256:[0-9a-f]{64}$ && $chrome =~ ^/ms-playwright/[A-Za-z0-9._/-]+$ ]]
work=$(mktemp -d "$base/dev-replay.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/app" "$work/out"
container=(/usr/bin/docker run --rm --init --pull never --read-only --cap-drop ALL --security-opt no-new-privileges
  --user "$(id -u):$(id -g)" --env HOME=/tmp --tmpfs /tmp:exec --memory 4096m --cpus 2 --pids-limit 512
  --mount "type=bind,src=$work/app,dst=/app" --workdir /app)
# No QA credentials, deployment keys or model settings are available while installing dependencies.
"${container[@]}" --entrypoint /bin/sh "$image" -ec '
  git clone -q --branch develop --depth 1 https://github.com/BCSDLab/BCSD_united.git .
  test "$(git rev-parse HEAD)" = "$1" || { echo "Stage no longer matches develop; skipping development replay" >&2; exit 1; }
  npx --yes pnpm@12.16.1 --filter @koin/web... install --frozen-lockfile --ignore-scripts >/dev/null
' prepare "$sha"
account=()
if [[ $access == authenticated ]]; then account=(--env-file "$base/stage-account.env"); fi
for number in $numbers; do
  [[ $number =~ ^[1-9][0-9]*$ ]]
  "${container[@]}" --cap-add SYS_CHROOT --security-opt "seccomp=$base/chromium-seccomp.json" --shm-size 256m \
    --mount "type=bind,src=$base/checkout,dst=/harness,readonly" \
    --mount "type=bind,src=$base/bun,dst=/opt/bun,readonly" \
    --mount "type=bind,src=$work/out,dst=/out" --mount "type=bind,src=$report/result.json,dst=/out/result.json,readonly" \
    --env "CHROME_BIN=$chrome" --env BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 "${account[@]}" \
    "$image" /opt/bun /harness/packages/web/src/dev-replay.ts --result /out/result.json --candidate "$number" --checkout /app ||
    echo "Development replay did not complete for candidate $number" >&2
  file="dev-replay-$number.json"
  if [[ -f "$work/out/$file" && ! -L "$work/out/$file" ]]; then
    install -m 600 -- "$work/out/$file" "$report/$file"
  fi
done
