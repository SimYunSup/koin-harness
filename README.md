# koin-harness

KOIN 제품 개발 하니스. 실제 앱을 지정 커밋으로 실행해 화면·흐름을 검사하고, 실행 보고서와 증거 파일로 기능·플랫폼별 통과를 판정한다. 대상 저장소는 웹 [BCSD_united](https://github.com/BCSDLab/BCSD_united), Android [KOIN_ANDROID](https://github.com/BCSDLab/KOIN_ANDROID), iOS [KOIN_iOS](https://github.com/BCSDLab/KOIN_iOS)다. 하니스는 대상 저장소를 수정하지 않고 별도 체크아웃을 읽어 실행한다.

사용법과 계약은 [docs/harness.md](docs/harness.md)에 있다.

## 패키지

| 패키지                                   | 내용                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [`packages/workflow`](packages/workflow) | 작업·상태 CLI, 실행기, 기능별 판정, 작업 보드, 피드백 원장, 디자인 QA·토큰·이미지 비교, 보안 리뷰 목록 |
| [`packages/web`](packages/web)           | 웹 시나리오·전체 화면 순회, Stage 웹 탐색, Rocky Desktop 정기 러너(`packages/web/ops`)                 |
| [`packages/mobile`](packages/mobile)     | Android Actions 실행 조회, iOS Simulator·Maestro 실행                                                  |
| [`packages/autofix`](packages/autofix)   | 오류 자동 수정 실행기와 독립 검증 이미지, Stage 웹 수정 PR ([README](packages/autofix/README.md))      |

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
    RUN --> X["web-explore.mjs"]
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
- Stage 탐색: `omp` 로그인과 `WEB_EXPLORE_MODEL`
- 자동 수정 검증: Linux Docker([packages/autofix/README.md](packages/autofix/README.md))
