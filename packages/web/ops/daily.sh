#!/usr/bin/bash
set -euo pipefail
umask 077
base="$HOME/.local/share/koin-stage-qa"
# 매시간 모든 화면을 검토한다: 로그인 모바일 → 비로그인 모바일 → 로그인 데스크톱 → 비로그인 데스크톱.
modes=("authenticated mobile" "anonymous mobile" "authenticated desktop" "anonymous desktop")
slot=$(( 10#$(TZ=Asia/Seoul /usr/bin/date +%H) % 4 ))
read -r access viewport <<< "${modes[$slot]}"
name="daily-$(/usr/bin/date -u +%Y%m%dt%H%M)-${access:0:4}-${viewport:0:3}"
status=0
"$base/run" "$name" 800 "$access" "$viewport" all >> "$base/daily.log" 2>&1 || status=$?
# 실패한 실행의 빈 결과를 이전 배포의 수정 요청으로 해석하지 않는다.
[[ -f "$base/reports/$name/result.json" ]] || exit 1
# 재현된 후보는 whatever-thinking-ai 계정으로 바로 이슈를 만든다.
"$base/publish-issues" "$base/reports/$name/result.json" >> "$base/daily.log" 2>&1 || { rc=$?; [[ $status -ne 0 ]] || status=$rc; }
# 등록 후 7일이 지난 미해결 이슈를 보관된 재현 기록에서 찾고, 독립 검증 후에만 PR을 연다.
# 수정 시도의 실패·거부는 daily.log에만 남기고 탐색 종료 상태를 바꾸지 않는다. 이전 시도가 돌고 있으면 건너뛴다.
/usr/bin/flock -n "$base/fix.lock" "$base/fix-findings" "$base/reports/$name/result.json" >> "$base/daily.log" 2>&1 ||
  echo "fix: fix-findings 종료 코드 $? ($(/usr/bin/date -Is))" >> "$base/daily.log"
exit "$status"
