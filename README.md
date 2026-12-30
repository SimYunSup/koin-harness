# koin-harness

KOIN 제품 개발 하니스. 실제 앱을 지정 커밋으로 실행해 화면·흐름을 검사하고, 실행 보고서와 증거 파일로 기능·플랫폼별 통과를 판정한다. 대상 저장소는 웹 [BCSD_united](https://github.com/BCSDLab/BCSD_united), Android [KOIN_ANDROID](https://github.com/BCSDLab/KOIN_ANDROID), iOS [KOIN_iOS](https://github.com/BCSDLab/KOIN_iOS)다. 하니스는 대상 저장소를 수정하지 않고 별도 체크아웃을 읽어 실행한다.

사용법과 계약은 [docs/harness.md](docs/harness.md)에 있다.

## 패키지

| 패키지                                             | 내용                                                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [`packages/workflow`](packages/workflow)           | 작업·상태 CLI, 실행기, 기능별 판정, 작업 보드, 피드백 원장, 디자인 QA·토큰·이미지 비교, 보안 리뷰 목록 |
| [`packages/web`](packages/web)                     | 웹 시나리오·전체 화면 순회, Stage 웹 탐색, Rocky Desktop 정기 러너(`packages/web/ops`)                 |
| [`packages/mobile`](packages/mobile)               | Android Actions 실행 조회, iOS Simulator·Maestro 실행                                                  |
| [`packages/autofix`](packages/autofix)             | 오류 자동 수정 실행기와 독립 검증 이미지, Stage 웹 수정 PR ([README](packages/autofix/README.md))      |
| [`packages/pr-review-bot`](packages/pr-review-bot) | Rocky Desktop에서 새 PR을 한 번 검토하고 이후 `@whatever-thinking-ai` 멘션에 응답하는 리뷰 봇          |

## 구조

```mermaid
flowchart TD
  T["작업 파일 · 프로필"] --> C["workflow: cli.mjs"]
  C --> R["workflow: runner.mjs"]
  R --> W["web: web-scenario · web-suite"]
  R --> M["mobile: android-suite · ios-scenario"]
  W --> E["실행 보고서 · 증거 파일"]
  M --> E
  E --> V["workflow: verify-matrix.mjs"]
  subgraph Stage["Rocky Desktop Stage QA"]
    D["cron: daily"] --> RUN["run: Docker"]
    RUN --> X["web-explore.ts"]
    X --> P["publish-issues"]
  end
  P --> I["BCSD_united 이슈"]
  I --> F["autofix: stage-gh-pr · 실행기"]
  F --> PR["BCSD_united develop PR"]
```

## 실행

```sh
pnpm install
pnpm test
KOIN_CHECKOUT=/절대/경로/BCSD_united pnpm test
```

KOIN 앱 파일이 필요한 테스트는 `KOIN_CHECKOUT`에 BCSD_united 체크아웃을 지정할 때만 돈다. 그 밖의 명령은 `pnpm development --help`와 [docs/harness.md](docs/harness.md)를 본다.

## 필수 조건

- Node 24.22.1, pnpm 12.16.1(corepack), Python 3(`packages/web/ops` 테스트)
- 웹: Chrome, 지정 커밋의 BCSD_united 체크아웃
- Android: `gh` 로그인(KOIN_ANDROID Actions 조회)
- iOS: macOS·Xcode·Maestro, KOIN_iOS 체크아웃
- Stage [자율 탐색](docs/harness.md#자율-탐색): `omp` 로그인과 `WEB_EXPLORE_MODEL`
- 자동 수정 검증: Linux Docker([packages/autofix/README.md](packages/autofix/README.md))
- PR 리뷰 봇 빌드: Bun 1.3.14, `pnpm --filter @koin-harness/pr-review-bot build`. Linux x64 실행 파일은 `packages/pr-review-bot/dist/pr-review-bot`에 생성된다. 실행 호스트에는 Node나 Bun이 필요 없다.

## PR 리뷰 봇

허용된 공개 저장소의 새 PR은 처음 리뷰 가능한 상태가 되면 한 번 검토한다. 이후 커밋만으로는 실행하지 않는다. 저장소 소유자·조직 멤버·협업자는 일반 댓글이나 인라인 댓글로 `@whatever-thinking-ai`를 호출한다. `@whatever-thinking-ai review opus`처럼 모델군을 지정할 수 있다. `astra`, `fable`은 운영자 전용이다. 실행 시 `omp models list`에서 해당 모델군의 최신 정식 버전을 선택한다. 같은 커밋과 모델군의 게시된 리뷰는 중복 게시하지 않는다. 지적이 없으면 승인(APPROVE) 리뷰를, 지적이 있으면 댓글(COMMENT) 리뷰를 남긴다. 판단이 서지 않으면(inconclusive) 아무것도 게시하지 않는다. 코드 수정·병합은 하지 않는다.

대형 PR은 한 번에 최대 18만 자씩 파일·변경 구간·줄 순서로 나눠 검토한다. GitHub가 전체 diff를 거부하면(HTTP 406) 파일별 변경을 조회한다. 큰 텍스트 파일의 패치까지 빠진 경우 공통 조상과 PR 커밋의 원문으로 재구성한다. 로컬 Git이 없는 Rocky Desktop에서는 네트워크를 차단한 `koin-autofix-executor:latest` 이미지의 Git을 사용한다.

PR에 저장된 기준 커밋이 현재 대상 브랜치보다 오래됐으면 현재 공통 조상부터 비교해 이미 반영된 변경을 제외한다. 비교 목록이 GitHub의 300파일 한도에 걸리면 두 공통 조상이 같을 때만 PR 전체 변경을 사용한다. 검토 중 대상 브랜치나 PR 커밋이 바뀌면 게시하지 않는다.

변경 파일 수와 추가·삭제 줄 수가 일치해야 하며, 일부 검사가 실패하거나 판단을 보류하면 부분 결과로 승인하거나 댓글을 달지 않는다. 모든 구간을 확인한 뒤 같은 커밋에 리뷰 하나만 게시한다. 지적은 우선순위 순으로 최대 12개까지 표시하고, 전체 모델 실행 시간은 20분으로 제한한다.

`~/.local/share/pr-review-bot/review.env`에 다음 두 값을 설정한다. 프로세스 환경 변수가 파일보다 우선한다. 누락되거나 잘못된 설정이면 실행하지 않는다. 저장소는 GitHub의 대소문자를 그대로 사용하고 기본 모델군은 `sol` 또는 `opus`로 설정한다. 변경은 다음 실행부터 적용된다.

```dotenv
PR_REVIEW_REPOS=BCSDLab/BCSD_united,BCSDLab/KOIN_ANDROID,BCSDLab/KOIN_iOS
PR_REVIEW_DEFAULT_FAMILY=sol
```

Rocky Desktop의 `~/.local/share/pr-review-bot/`에 `bin/pr-review-bot`, `bin/gh`, `bin/omp`와 `run.sh`를 둔다. `gh` 디렉터리는 봇 전용 `GH_CONFIG_DIR`이며 `omp`는 호스트 인증을 사용한다. `PATH="$HOME/.local/share/pr-review-bot/bin:$PATH" pr-review-bot BCSDLab/BCSD_united#123`으로 게시 없이 확인한다. 수동 게시는 `--publish`가 필요하다. `ready` 파일이 있을 때만 cron이 매분 `run.sh`를 실행한다. `watch.lock`과 `watch/state.json`은 교체하지 않는다. 새 저장소는 첫 실행 이후 생성된 PR과 댓글부터 처리한다.
