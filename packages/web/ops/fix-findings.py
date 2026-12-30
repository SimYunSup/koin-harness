#!/usr/bin/python3
"""publish-issues가 연 Stage 이슈마다 omp로 수정 패치를 만들고, stage-gh-pr.mjs가 독립 검증한 뒤 봇 fork에서 PR을 연다.

- 재현·재실행이 일치한 제품 결함 중 봇이 등록한 지 7일이 지난 미해결 이슈만 다룬다.
- 현재 Stage와 develop이 같고 그 배포에서 재현한 경우만 처리한다. 이슈·배포별 한 번, 하루(KST) 최대 한 번이다.
- 한 번 실행에 MAX_ATTEMPTS개만 시도한다. 모델은 시간 제한(MODEL_SECONDS) 안에서만 돈다.
- 게시 계정은 whatever-thinking-ai로 고정하고 자동 병합하지 않는다. 검증·게시 판단은 stage-gh-pr.mjs가 한다.
"""
import datetime
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

ACCOUNT = "whatever-thinking-ai"
REPO = "BCSDLab/BCSD_united"
TARGET = "https://stage.koreatech.in"
MARKER = "koin-stage-qa:"
ISSUE_AGE = datetime.timedelta(days=7)
ISSUE_KEY = re.compile(rf"<!-- {MARKER}([0-9a-f]{{16}}) -->")
LINKED_PULLS = """query($owner:String!,$repo:String!,$number:Int!) {
  repository(owner:$owner,name:$repo) {
    issue(number:$number) {
      closedByPullRequestsReferences(first:100,includeClosedPrs:true) {
        nodes { state }
        pageInfo { hasNextPage }
      }
    }
  }
}"""
BASE = Path.home() / ".local/share/koin-stage-qa"
GH_CONFIG = BASE / "github"
GH_BIN = Path.home() / ".local/bin/gh"
OMP_BIN = Path.home() / ".local/bin/omp"
# Trusted autofix scripts come from the installed koin-harness checkout, not the job's repository.
PUBLISHER = BASE / "checkout/packages/autofix/src"
STATE = BASE / "fix-state.json"
WORK = BASE / "fix-work"
MIRROR = BASE / "fix-repo"
IMAGE = "koin-autofix-executor:latest"
MODEL = os.environ.get("STAGE_FIX_MODEL", "openai-codex/gpt-6.2-sol")
MODEL_SECONDS = 1500
PUBLISH_SECONDS = 2 * 60 * 60
MAX_ATTEMPTS = int(os.environ.get("STAGE_FIX_MAX_ATTEMPTS", "1"))
KST = datetime.timezone(datetime.timedelta(hours=9))
DESCRIPTIONS = {
    "horizontal-page-overflow": "페이지 너비가 뷰포트보다 넓어져 가로 스크롤이 생겼다.",
    "navigation-did-not-complete": "링크·버튼으로 화면 이동을 시작했지만 이동이 끝나지 않았다.",
    "rendered-error-boundary": "화면이 오류 경계(error boundary)를 렌더링했다.",
    "uncaught-error-reported": "화면을 열거나 조작할 때 처리되지 않은 오류가 Sentry로 보고됐다.",
    "intent-destination-mismatch": "조작한 컨트롤이 가리키는 곳과 실제 도착한 화면이 다르다.",
    "announced-control-state-unchanged": "컨트롤을 조작했지만 접근성 상태가 바뀌지 않았다.",
}


def log(message):
    print(f"fix: {message}", flush=True)


def gh_api(path, paginate=False, body=None):
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("GH_", "GITHUB_"))}
    env.update(GH_CONFIG_DIR=str(GH_CONFIG), GH_PROMPT_DISABLED="1")
    args = [str(GH_BIN), "api", "--hostname", "github.com", "--method", "POST" if body else "GET", path]
    if paginate:
        args[2:2] = ["--paginate", "--slurp"]
    if body:
        args += ["--input", "-"]
    proc = subprocess.run(args, input=json.dumps(body) if body else None, capture_output=True,
                          text=True, env=env, timeout=120)
    if proc.returncode != 0:
        raise RuntimeError(f"gh api {path} 실패: {proc.stderr.strip()[:300]}")
    return json.loads(proc.stdout) if proc.stdout.strip() else None


def key_of(signature, view):
    return hashlib.sha256(f"{signature}\n{view}".encode()).hexdigest()[:16]


def ready_issue_key(issue, now):
    if ("pull_request" in issue or issue.get("state") != "open" or
            (issue.get("user") or {}).get("login") != ACCOUNT or issue.get("assignees") != []):
        return None
    match = ISSUE_KEY.search(issue.get("body") or "")
    if not match:
        return None
    try:
        created = datetime.datetime.fromisoformat(issue["created_at"])
    except (KeyError, TypeError, ValueError):
        return None
    if created.tzinfo is None or now - created < ISSUE_AGE:
        return None
    return match[1]


def open_issues(now):
    pages = gh_api(f"repos/{REPO}/issues?creator={ACCOUNT}&state=open&sort=created&direction=asc&per_page=100",
                   paginate=True)
    found = {}
    for issue in (item for page in pages for item in page):
        if key := ready_issue_key(issue, now):
            found.setdefault(key, issue)
    return found


def has_linked_fix(number):
    owner, repo = REPO.split("/")
    response = gh_api("graphql", body={"query": LINKED_PULLS, "variables": {
        "owner": owner, "repo": repo, "number": number,
    }})
    if response.get("errors"):
        raise RuntimeError(f"#{number}: 연결된 PR을 확인할 수 없음")
    pulls = response["data"]["repository"]["issue"]["closedByPullRequestsReferences"]
    return pulls["pageInfo"]["hasNextPage"] or any(pull["state"] != "CLOSED" for pull in pulls["nodes"])


def has_pull(key):
    head = f"{ACCOUNT}:fix/stage-qa-{key}"
    return gh_api(f"repos/{REPO}/pulls?state=all&base=develop&head={head}")


def findings(paths, keys, app_sha):
    seen = {}
    for raw in paths:
        file = Path(raw)
        if not file.is_file():
            log(f"{file} 없음")
            continue
        report = json.loads(file.read_text())
        if (report.get("target") != TARGET or report.get("environment") != "stage" or
                report.get("appSha") != app_sha or report.get("status") != "reproduced"):
            continue
        for index, cand in enumerate(report.get("candidates") or []):
            sig, view = cand.get("signature"), cand.get("view")
            if cand.get("status") != "reproduced" or cand.get("replay") != "matched" or sig not in DESCRIPTIONS:
                continue
            key = key_of(sig, view)
            if key in keys:
                seen.setdefault(key, {"file": file, "report": report, "index": index, "candidate": cand})
        if len(seen) == len(keys):
            break
    return seen


def docker(args, timeout):
    command = ["/usr/bin/docker", "run", "--rm", "--init", "--pull", "never", "--user", f"{os.getuid()}:{os.getgid()}",
               "--cap-drop", "ALL", "--security-opt", "no-new-privileges", *args]
    proc = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    return proc.returncode, proc.stdout, proc.stderr


def bind(src, dst=None, readonly=False):
    return ["--mount", f"type=bind,src={src},dst={dst or src}" + (",readonly" if readonly else "")]


def prepare(work):
    """작업 디렉터리에 develop 얕은 클론을 만들고 그 커밋을 돌려준다. 게시용 git 저장소도 없으면 만든다."""
    MIRROR.mkdir(mode=0o700, exist_ok=True)
    script = (
        "set -eu; [ -d /mirror/.git ] || git init -q /mirror; "
        "git clone -q --depth 1 --branch develop --single-branch https://github.com/BCSDLab/BCSD_united.git /w/repo; "
        "git -C /w/repo rev-parse HEAD"
    )
    code, out, err = docker([*bind(work, "/w"), *bind(MIRROR, "/mirror"), "--env", "HOME=/tmp", "--tmpfs", "/tmp",
                             "--memory", "1024m", "--entrypoint", "sh", IMAGE, "-c", script], 600)
    if code != 0:
        raise RuntimeError(f"develop 클론 실패: {err.strip()[-300:]}")
    return out.strip().splitlines()[-1]


def prompt(finding, issue, report):
    sig, view = finding["signature"], finding["view"]
    lines = [
        f"BCSDLab/BCSD_united 웹 앱(apps/web)의 Stage 결함 이슈 #{issue['number']}을 고친다.",
        f"- 판정 `{sig}`: {DESCRIPTIONS[sig]}",
        f"- 화면(정규화한 라우트 모양): `{view}`, 진입 URL `{finding.get('entry')}`",
        f"- 접근: {report.get('access')}, 뷰포트: {report.get('viewport')}, 대상: {TARGET}",
    ]
    lines += [
        "",
        "규칙:",
        "1. 현재 디렉터리는 develop의 깨끗한 체크아웃이다. 원인을 찾아 apps/web/src 아래만 최소로 고친다.",
        "2. apps/web/test/ 바로 아래에 새 회귀 검사 파일 하나(<이름>.test.ts, node:test + tsx, 기존 검사와 같은 방식)를 만든다. "
        "고치기 전 코드에서는 실패하고 고친 뒤에는 통과해야 한다. 기존 검사 파일은 고치거나 지우지 않는다.",
        "3. 다른 경로(package.json, lockfile, scripts, 문서)는 바꾸지 않는다. git commit·push·PR 생성은 하지 않는다.",
        "4. 검사를 돌리려면 `corepack pnpm install --frozen-lockfile --ignore-scripts` 뒤 "
        "`cd apps/web && node --import tsx --test test/<새 파일>`을 쓴다. 고친 코드를 되돌려 검사가 실패하는지도 확인한다.",
        "5. 끝나면 바꾼 파일과 이유를 한국어로 짧게 적는다.",
    ]
    return "\n".join(lines)


def generate(work, text):
    (work / "cache").mkdir(mode=0o700, exist_ok=True)
    # HOME은 tmpfs이고 그 아래 .omp만 로그인 상태를 담은 호스트 디렉터리다. 의존성 캐시는 작업 디렉터리에 둔다.
    args = [
        "--tmpfs", "/qa-home:rw,nosuid,nodev,size=256m",
        *bind(work / "repo", "/work"),
        *bind(work / "cache", "/cache"),
        *bind(Path.home() / ".omp", "/qa-home/.omp"),
        *bind(OMP_BIN, "/opt/omp", readonly=True),
        "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1024m", "--memory", "4096m", "--cpus", "2",
        "--pids-limit", "1024", "--env", "HOME=/qa-home", "--env", "CI=true", "--env", "HUSKY=0",
        "--env", "COREPACK_HOME=/cache/corepack", "--env", "COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
        "--env", "npm_config_store_dir=/cache/pnpm-store", "--env", "XDG_CACHE_HOME=/cache/xdg",
        "--workdir", "/work", "--entrypoint", "/opt/omp", IMAGE,
        "-p", "--model", MODEL, "--thinking", "high", "--max-time", str(MODEL_SECONDS), "--auto-approve",
        "--no-session", "--no-title", "--cwd", "/work", text,
    ]
    code, out, err = docker(args, MODEL_SECONDS + 300)
    (work / "model.log").write_text(out[-20000:] + "\n--- stderr ---\n" + err[-8000:])
    if code != 0:
        raise RuntimeError(f"omp 종료 코드 {code}: {err.strip()[-300:]}")


def collect(work, base_sha):
    args = [*bind(work / "repo", "/work", readonly=True), *bind(PUBLISHER, readonly=True), *bind(work / "out", "/out"),
            "--env", "HOME=/tmp", "--tmpfs", "/tmp", "--read-only", "--network", "none", IMAGE,
            "sh", "-c", f"git config --global --add safe.directory /work && node {PUBLISHER}/stage-gh-pr.mjs "
                        f"--collect --checkout /work --base {base_sha} --patch /out/patch.json"]
    code, out, err = docker(args, 300)
    if code != 0:
        raise RuntimeError(f"패치 수집 거부: {(err or out).strip()[-400:]}")
    return out.strip()


def publish(work, report_file, index, issue):
    tmp = work / "tmp"
    tmp.mkdir(mode=0o700, exist_ok=True)
    args = [
        *bind(PUBLISHER, readonly=True), *bind(MIRROR), *bind(tmp), *bind(GH_CONFIG),
        *bind(GH_BIN, "/usr/local/bin/gh", readonly=True),
        *bind(report_file, "/input/report.json", readonly=True), *bind(work / "out", "/input/out", readonly=True),
        "--mount", "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock",
        "--group-add", str(os.stat("/var/run/docker.sock").st_gid),
        "--read-only", "--tmpfs", "/tmp", "--memory", "2048m", "--env", "HOME=/tmp", "--env", f"TMPDIR={tmp}",
        "--env", f"RUNNER_TEMP={tmp}", "--env", f"STAGE_QA_GH_CONFIG={GH_CONFIG}",
        "--env", "STAGE_QA_GH_BIN=/usr/local/bin/gh", IMAGE,
        "node", f"{PUBLISHER}/stage-gh-pr.mjs", "--publish", "--checkout", str(MIRROR), "--report",
        "/input/report.json", "--candidate", str(index), "--patch", "/input/out/patch.json", "--issue", str(issue),
    ]
    code, out, err = docker(args, PUBLISH_SECONDS)
    (work / "publish.log").write_text(out[-20000:] + "\n--- stderr ---\n" + err[-40000:])
    if code != 0:
        # 검증기·발행기가 던진 첫 원인(예: "Runtime API smoke failed")을 남긴다. 바깥 "node failed"는 결과일 뿐이다.
        causes = [line.strip() for line in err.splitlines() if line.startswith("Error: ") and "node failed" not in line]
        reason = causes[0] if causes else (err.strip().splitlines() or ["알 수 없음"])[-1]
        raise RuntimeError(f"검증·게시 거부: {reason.strip()[:400]}")
    return json.loads(out.strip().splitlines()[-1])


def pending_issues(issues, state, app_sha, today):
    pending = {}
    for key, issue in issues.items():
        previous = state.get(key, {})
        if previous.get("issue") == issue["number"] and (
                previous["date"] == today or app_sha in previous.get("attemptedShas", [])):
            continue
        pending[key] = issue
    return pending


def save_state(state):
    temporary = STATE.with_suffix(".tmp")
    temporary.write_text(json.dumps(state, indent=2))
    temporary.chmod(0o600)
    temporary.replace(STATE)


def main(current, paths, now):
    os.umask(0o077)
    latest = json.loads(current.read_text())
    app_sha = latest.get("appSha")
    if (latest.get("target") != TARGET or latest.get("environment") != "stage" or
            not isinstance(app_sha, str) or not re.fullmatch(r"[0-9a-f]{40}", app_sha)):
        log("현재 Stage 배포 커밋을 확인할 수 없어 수정하지 않음")
        return 0
    login = gh_api("user")["login"]
    if login != ACCOUNT:
        raise SystemExit(f"gh 계정이 {ACCOUNT}가 아니라 {login}이다")
    today = now.astimezone(KST).date().isoformat()
    state = json.loads(STATE.read_text()) if STATE.is_file() else {}
    issues = open_issues(now)
    if not issues:
        log("등록 후 7일이 지난 미할당 봇 이슈 없음")
        return 0
    eligible = pending_issues(issues, state, app_sha, today)
    if not eligible:
        return 0
    candidates = findings(paths, eligible.keys(), app_sha)
    if not candidates:
        log(f"현재 배포({app_sha[:7]})에서 재현된 수정 대상 없음")
        return 0
    if gh_api(f"repos/{REPO}/git/ref/heads/develop")["object"]["sha"] != app_sha:
        log("Stage와 develop 커밋이 달라 수정하지 않음")
        return 0
    attempts = 0
    failed = 0
    for key, issue in eligible.items():
        item = candidates.get(key)
        if not item:
            continue
        previous = state.get(key, {})
        if previous.get("issue") != issue["number"]:
            previous = {}
        if previous and "attemptedShas" not in previous:
            # Legacy receipts have no revision. Do not retry evidence they already covered.
            captured = datetime.datetime.fromisoformat(item["report"]["startedAt"]).astimezone(KST).date()
            if captured <= datetime.date.fromisoformat(previous["date"]):
                continue
        cand = item["candidate"]
        label = f"{cand['signature']} {cand['view']}"
        pulls = has_pull(key)
        if pulls:
            log(f"{label} → PR {pulls[0]['html_url']} 있음, 건너뜀")
            continue
        if attempts >= MAX_ATTEMPTS:
            log(f"{label} → 이번 실행의 시도 한도({MAX_ATTEMPTS}) 초과, 다음 실행으로 미룸")
            continue
        if has_linked_fix(issue["number"]):
            log(f"{label} → 연결된 활성 또는 머지된 PR 있음, 건너뜀")
            continue
        # A missing runtime or failed checkout is not an attempted repair.
        subprocess.run(["/usr/bin/docker", "image", "inspect", "--format", "{{.Id}}",
                        IMAGE, "koin-error-verifier:latest"], stdout=subprocess.DEVNULL, check=True, timeout=30)
        attempts += 1
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dt%H%M%S")
        work = WORK / f"{key}-{stamp}"
        (work / "out").mkdir(mode=0o700, parents=True)
        receipt = None
        try:
            base_sha = prepare(work)
            if base_sha != app_sha:
                log("체크아웃 중 develop 커밋이 변경되어 수정하지 않음")
                break
            receipt = {"date": today, "issue": issue["number"], "appSha": app_sha,
                       "attemptedShas": [*previous.get("attemptedShas", []), app_sha],
                       "runId": item["report"]["runId"], "result": "started", "work": str(work)}
            state[key] = receipt
            save_state(state)
            log(f"{label} → #{issue['number']} 수정 시도 ({work.name})")
            generate(work, prompt(cand, issue, item["report"]))
            log(f"{label} → 수집 {collect(work, base_sha)}")
            result = publish(work, item["file"], item["index"], issue["number"])
            receipt["result"] = f"{result.get('status')} {result.get('url', '')}".strip()
            log(f"{label} → {receipt['result']}")
        except (RuntimeError, subprocess.TimeoutExpired, ValueError) as error:
            failed += 1
            reason = f"refused: {str(error)[:400]}"
            if receipt:
                receipt["result"] = reason
            log(f"{label} → {reason}")
        finally:
            if receipt:
                save_state(state)
            # 모델이 받은 의존성·임시 검증 디렉터리는 크다. 기록(log)과 패치만 남긴다.
            for name in ("repo", "tmp", "cache"):
                shutil.rmtree(work / name, ignore_errors=True)
    return 1 if failed else 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: fix-findings.py CURRENT_STAGE_RESULT_JSON")
    reports = sorted((BASE / "reports").glob("*/result.json"), reverse=True)
    sys.exit(main(Path(sys.argv[1]), reports, datetime.datetime.now(datetime.timezone.utc)))
