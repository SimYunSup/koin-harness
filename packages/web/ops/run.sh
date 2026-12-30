#!/usr/bin/bash
set -euo pipefail
umask 077
base="$HOME/.local/share/koin-stage-qa"
run="$1"
steps="${2:-800}"
access="${3:-anonymous}"
viewport="${4:-mobile}"
mode="${5:-all}"
[[ "$run" =~ ^[a-z0-9-]{1,64}$ && "$steps" =~ ^([1-9][0-9]?|[1-7][0-9]{2}|800)$ ]]
[[ "$access" =~ ^(anonymous|authenticated)$ && "$viewport" =~ ^(mobile|desktop)$ && "$mode" =~ ^(all|free)$ ]]
account=()
if [[ "$access" == authenticated ]]; then
  [[ -f "$base/stage-account.env" ]]
  account=(--env-file "$base/stage-account.env")
fi
budget=(--steps "$steps")
if [[ "$mode" == all ]]; then budget=(--all-screens --steps-per-entry 6 --steps "$steps"); fi
exec 9>"$base/run.lock"
flock -n 9
issue_routes=()
if [[ "$mode" == all ]]; then
  if ! exclusions=$(timeout 30s "$base/publish-issues" --issue-exclusions); then
    echo 'KOIN Stage QA: issue lookup failed; skipping this sweep to avoid replaying known findings.' >&2
    exit 1
  fi
  routes='' keys=''
  while IFS= read -r item; do
    if [[ "$item" == /* ]]; then
      routes+="$item"$'\n'
    elif [[ "$item" =~ ^[0-9a-f]{16}$ ]]; then
      keys+="$item"$'\n'
    elif [[ -n "$item" ]]; then
      echo 'KOIN Stage QA: malformed issue exclusion' >&2
      exit 1
    fi
  done <<< "$exclusions"
  issue_routes=(--env "KOIN_QA_ISSUE_ROUTES=${routes%$'\n'}" --env "KOIN_QA_ISSUE_KEYS=${keys%$'\n'}")
fi
/usr/bin/docker run --rm --init --pull never --read-only --user "$(id -u):$(id -g)" \
  --memory 2048m --cpus 2 --pids-limit 384 --shm-size 256m --cap-drop ALL --cap-add SYS_CHROOT \
  --security-opt no-new-privileges --security-opt "seccomp=$base/chromium-seccomp.json" \
  --tmpfs /tmp:rw,nosuid,nodev,size=640m \
  --mount "type=bind,src=$base/checkout,dst=/work,readonly" \
  --mount "type=bind,src=$base/reports,dst=/work/.runs" \
  --mount "type=bind,src=$HOME/.omp,dst=/qa-home/.omp" \
  --mount "type=bind,src=$HOME/.local/bin/omp,dst=/opt/omp,readonly" \
  --mount "type=bind,src=$base/omp-run,dst=/opt/omp-run,readonly" \
  --mount "type=bind,src=$base/bun,dst=/opt/bun,readonly" --env BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
  --env HOME=/tmp --env OMP_BIN=/opt/omp-run "${account[@]}" "${issue_routes[@]}" \
  --env WEB_EXPLORE_MODEL=openai-codex/gpt-6.1-terra \
  --env CHROME_BIN=/ms-playwright/chromium-1248/chrome-linux64/chrome \
  --workdir /work mcr.microsoft.com/playwright@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f \
  /opt/bun packages/web/src/web-explore.ts --checkout . --out ".runs/$run" \
  --deployed-stage --access "$access" --viewport "$viewport" "${budget[@]}"

# Keep the private map key out of the browser, app and planner container.
if [[ -r "$base/stage-maps.pem" ]]; then
  "$base/bun" "$base/checkout/packages/web/src/stage-maps.ts" "$base/reports/$run/result.json" "$base/stage-maps.pem" ||
    echo 'Stage source mapping failed; retaining generated positions.' >&2
fi
if [[ "$mode" == all ]]; then
  timeout 600s bash "$base/checkout/packages/web/ops/dev-replay.sh" "$run" ||
    echo 'Development diagnostics unavailable; keeping the original Stage evidence.' >&2
fi
