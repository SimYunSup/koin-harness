#!/usr/bin/env python3
"""Publish replay-confirmed KOIN Stage findings from the scheduled explorer's result.json."""
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

ACCOUNT = "whatever-thinking-ai"
REPO = "BCSDLab/BCSD_united"
FORK = f"{ACCOUNT}/BCSD_united"
BRANCH = "stage-qa-evidence"
TARGET = "https://stage.koreatech.in"
BASE = Path.home() / ".local/share/koin-stage-qa"
MARKER = "koin-stage-qa:"
ENTRY = re.compile(r"/(?:[a-z0-9-]+(?:/[a-z0-9-]+)*)?")
VIEW = re.compile(r"/(?:(?:[a-z0-9-]+|:page)(?:/(?:[a-z0-9-]+|:page))*)?")
# Catalogue entries may carry Korean or upper-case segments (e.g. /auth/findpw/계정인증).
CATALOG_ENTRY = re.compile(r"/[^\s()\[\]<>`?#]{0,199}")
PROBLEMS = {
    "anonymous-protected-screen": ("비로그인 상태에서 보호 화면이 열립니다", "로그인 화면으로 이동합니다."),
    "horizontal-page-overflow": ("페이지가 가로로 넘칩니다", "가로 스크롤 없이 화면이 뷰포트에 맞습니다."),
    "navigation-did-not-complete": ("링크를 눌러도 화면이 바뀌지 않습니다", "링크의 도착 화면이 열립니다."),
    "rendered-error-boundary": ("오류 화면이 표시됩니다", "오류 화면 없이 페이지가 열립니다."),
    "uncaught-error-reported": ("처리되지 않은 스크립트 오류가 발생합니다", "스크립트 오류 없이 화면이 동작합니다."),
    "intent-destination-mismatch": ("조작 후 필요한 UI가 보이지 않습니다", None),
    "announced-control-state-unchanged": ("조작 후 컨트롤 상태가 바뀌지 않습니다", None),
}
EXPECTED = {
    "search-field": "검색 입력란이 표시됩니다.",
    "password-change-form": "새 비밀번호 입력란이 표시됩니다.",
    "login-form": "로그인 양식이 표시됩니다.",
    "expanded": "컨트롤이 펼쳐집니다.",
    "collapsed": "컨트롤이 접힙니다.",
    "selected": "컨트롤이 선택됩니다.",
}
ACTIONS = {"click": "클릭", "back": "뒤로가기", "scroll-down": "아래로 스크롤",
           "scroll-up": "위로 스크롤", "confirm-auth": "재인증"}
REGIONS = {"content": "본문", "navigation": "탐색 메뉴", "footer": "푸터", "dialog": "대화상자"}
MISSING_UI = {
    "search-field": "검색 입력란을 찾지 못했습니다.",
    "password-change-form": "새 비밀번호 입력란을 찾지 못했습니다.",
    "login-form": "로그인 양식을 찾지 못했습니다.",
}
CONTROLS = {"search": "검색", "passwordChange": "비밀번호 변경", "login": "로그인",
            "button": "버튼", "link": "링크", "tab": "탭"}
ACT_REQUIRED = {"intent-destination-mismatch", "navigation-did-not-complete", "announced-control-state-unchanged"}
# 운영 빌드의 React는 오류를 번호로만 알린다. 자주 나오는 번호는 뜻을 함께 적는다.
REACT_ERROR = re.compile(r"Minified React error #(\d+)")
REACT_ERRORS = {
    code: "서버가 그린 화면과 브라우저가 그린 화면이 달라 하이드레이션에 실패했습니다."
    for code in ("418", "419", "421", "422", "423", "425")
}


def gh(*args, body=None):
    result = subprocess.run(
        [str(Path.home() / ".local/bin/gh"), *args],
        input=None if body is None else json.dumps(body),
        capture_output=True, text=True, check=True,
        env={**os.environ, "GH_CONFIG_DIR": str(BASE / "github")},
    )
    return json.loads(result.stdout) if result.stdout.strip() else None


def api(path, method="GET", body=None):
    args = ["api", "--hostname", "github.com", "--method", method, path]
    if body is not None:
        args += ["--input", "-"]
    return gh(*args, body=body)


def existing_issues():
    found = {}
    pages = gh("api", "--hostname", "github.com", "--paginate", "--slurp",
               f"repos/{REPO}/issues?creator={ACCOUNT}&state=all&per_page=100")
    for issue in (item for page in pages for item in page):
        if "pull_request" in issue or issue["user"]["login"] != ACCOUNT:
            continue
        match = re.search(rf"<!-- {MARKER}([0-9a-f]{{16}}) -->", issue.get("body") or "")
        if match:
            key = match[1]
            old = found.get(key)
            if old is None or (issue["state"] == "open", issue["number"]) > (old["state"] == "open", old["number"]):
                found[key] = issue
    return found


def issue_key(signature, view):
    return hashlib.sha256(f"{signature}\n{view}".encode()).hexdigest()[:16]


def already_handled(issue):
    return issue["state"] == "open" or issue.get("state_reason") == "not_planned"


def issue_exclusions(issues):
    # A dismissed finding excludes only that signature/view, not the entire page.
    yield from open_issue_routes(issues)
    for key, issue in issues.items():
        if already_handled(issue):
            yield key


def open_issue_routes(issues):
    routes = set()
    for key, issue in issues.items():
        if issue["state"] != "open":
            continue
        title = re.fullmatch(r"\[Stage 탐색\] (\S+): .+", issue.get("title") or "")
        if title and ENTRY.fullmatch(title[1]):
            routes.add(title[1])
            continue
        body = issue.get("body") or ""
        view = re.search(r"^- 화면: `([^`]+)`[ \t]*\r?$", body, re.MULTILINE)
        signature = re.search(r"^- 판정: `([^`]+)`:", body, re.MULTILINE)
        if (view and signature and ENTRY.fullmatch(view[1]) and signature[1] in PROBLEMS
                and issue_key(signature[1], view[1]) == key):
            routes.add(view[1])
    return sorted(routes)


def upload(key, directory, name):
    if not isinstance(name, str) or not re.fullmatch(r"0[12]-(?:observed|replay)-[1-9][0-9]*\.png", name):
        return None
    file = directory / name
    if not file.is_file() or file.is_symlink():
        return None
    path = f"stage-qa/{key}/{directory.name}-{name}"
    try:
        api(f"repos/{FORK}/contents/{path}?ref={BRANCH}")
    except subprocess.CalledProcessError as error:
        if "HTTP 404" not in error.stderr:
            raise
        api(f"repos/{FORK}/contents/{path}", "PUT", {
            "message": f"stage-qa evidence {key}", "branch": BRANCH,
            "content": base64.b64encode(file.read_bytes()).decode("ascii"),
        })
    return f"https://raw.githubusercontent.com/{FORK}/{BRANCH}/{path}"


def plain(value, limit=300):
    """One-line text that cannot break out of an inline code span."""
    if not isinstance(value, (str, int)):
        return ""
    return " ".join(str(value).replace("`", "'").split())[:limit]


def safe_token(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]+", value)


def describe_step(step):
    action = ACTIONS.get(step.get("action"))
    origin, destination = step.get("from"), step.get("to")
    if not action or not all(isinstance(v, str) and VIEW.fullmatch(v) for v in (origin, destination)):
        return None
    if step["action"] == "click":
        control = step.get("control") or {}
        intent, role, region = (control.get(key) for key in ("intent", "role", "region"))
        if not safe_token(intent) or not safe_token(role) or region not in REGIONS:
            return None
        name = CONTROLS.get(intent, f"`{intent}`")
        action = f"{REGIONS[region]}의 {name} {CONTROLS.get(role, f'`{role}`')} {action}"
        ordinal = step.get("occurrence")
        if isinstance(ordinal, int) and ordinal > 1:
            action += f" (같은 유형 중 {ordinal}번째)"
    location = f"`{origin}` → `{destination}`"
    if step.get("sameViewUrlChanged") is True:
        location += " (같은 경로 유형에서 URL 변경)"
    return f"{action}: {location}"


def findings(paths):
    grouped = {}
    for path in map(Path, paths):
        if not path.is_file():
            continue
        report = json.loads(path.read_text(encoding="utf-8"))
        if report.get("target") != TARGET or report.get("environment") != "stage":
            continue
        for candidate in report.get("candidates") or []:
            sig, view = candidate.get("signature"), candidate.get("view")
            if candidate.get("status") != "reproduced" or candidate.get("replay") != "matched" or sig not in PROBLEMS:
                continue
            entry = candidate.get("entry") or report.get("entry")
            evidence = candidate.get("reproduction") or {}
            steps = [describe_step(step) for step in evidence.get("steps", [])]
            expected = EXPECTED.get(candidate.get("expected")) or PROBLEMS[sig][1]
            if not (CATALOG_ENTRY.fullmatch(entry or "") and VIEW.fullmatch(view or "") and expected and evidence
                    and all(steps) and (sig not in ACT_REQUIRED or steps)):
                print(f"skip: {sig} — 재현 정보 부족")
                continue
            key = issue_key(sig, view)
            grouped.setdefault(key, {"signature": sig, "view": view, "hits": []})["hits"].append(
                (report, candidate, path.parent, entry, steps, expected)
            )
    return grouped


def source_links(error, sha):
    if not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{40}", sha):
        return []
    links = []
    for frame in error.get("frames") or []:
        position = frame.get("original") if isinstance(frame, dict) else None
        if not isinstance(position, str):
            continue
        match = re.fullmatch(r"(apps/web/src/(?:[\w.$@-]+/)*[\w.$@-]+\.[jt]sx?):([1-9]\d{0,6}):([1-9]\d{0,6})", position)
        if not match or any(part in (".", "..") for part in match[1].split("/")):
            continue
        link = f"[`{position}`](https://github.com/{REPO}/blob/{sha}/{quote(match[1])}#L{match[2]})"
        if link not in links:
            links.append(link)
        if len(links) == 5:
            break
    return links


def development_summary(directory, report, candidate):
    sha = report.get("appSha")
    if not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{40}", sha):
        return None
    index = next(i for i, item in enumerate(report["candidates"], 1) if item is candidate)
    path = directory / f"dev-replay-{index}.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if (not isinstance(data, dict) or data.get("schemaVersion") != 1 or data.get("appSha") != sha
            or data.get("candidate") != index or data.get("runId") != report["runId"]):
        return None
    if data.get("status") == "completed" and isinstance(data.get("hydration"), bool):
        return "하이드레이션 불일치 확인" if data["hydration"] else "하이드레이션 불일치 미관찰"
    return {"diverged": "경로 불일치", "blocked": "실행 차단"}.get(data.get("status"))


def render(key, finding, previous, save_screenshot):
    sig, view = finding["signature"], finding["view"]
    problem = PROBLEMS[sig][0]
    title = f"[Stage 탐색] {view}: {problem}"
    lines = ["Stage에서 아래 동작을 처음 발견한 뒤, 새 브라우저 세션에서 다시 확인했습니다."]
    if previous:
        lines.append(f"\n이전 이슈: #{previous['number']}")
    for report, candidate, directory, entry, steps, expected in finding["hits"][:2]:
        access = "로그인" if report.get("access") == "authenticated" else "비로그인"
        viewport = "데스크톱" if report.get("viewport") == "desktop" else "모바일"
        lines += ["", f"## 재현 방법 — {access} · {viewport}", "",
                  f"1. [{entry}]({TARGET}{quote(entry, safe='/')})를 엽니다."]
        lines.extend(f"{index}. {step}" for index, step in enumerate(steps, 2))
        lines += ["", f"- 기대: {expected}", f"- 실제: `{view}`에서 {problem}."]
        for error in (candidate.get("errors") or [])[:3]:
            if not isinstance(error, dict):
                continue
            summary = ": ".join(part for part in (plain(error.get("type"), 80), plain(error.get("message"))) if part)
            lines.append(f"- 오류: `{summary or '내용 없음'}`")
            react = REACT_ERROR.search(summary)
            if react and react[1] in REACT_ERRORS:
                lines.append(f"  - 뜻: {REACT_ERRORS[react[1]]}")
            where, function = plain(error.get("location"), 200), plain(error.get("function"), 120)
            if where:
                lines.append(f"  - 위치: `{where}`" + (f" (`{function}`)" if function else ""))
            components = error.get("components")
            if isinstance(components, list):
                names = [item for item in components[:12] if isinstance(item, str) and re.fullmatch(r"[A-Z][A-Za-z0-9_$]{0,79}", item)]
                if names:
                    lines.append(f"  - React 컴포넌트: `{' ← '.join(names)}`")
            for link in source_links(error, report.get("appSha")):
                lines.append(f"  - 원본: {link}")
        if sig == "uncaught-error-reported":
            summary = development_summary(directory, report, candidate)
            if summary:
                lines.append(f"- 같은 커밋 개발 모드: {summary}")
        if candidate.get("expected") in MISSING_UI:
            lines.append(f"- 확인되지 않은 요소: {MISSING_UI[candidate['expected']]}")
        for field, caption in (("surfaces", "확인된 화면 유형"), ("capabilities", "확인된 UI")):
            values = [f"`{token}`" for token in candidate["reproduction"].get(field, []) if safe_token(token)]
            if values:
                lines.append(f"- {caption}: {', '.join(values)}")
        app = report.get("appSha")
        lines.append(f"- 실행: `{report['runId']}` · {report['startedAt']} · 하네스: `{report['harnessSha'][:7]}`"
                     + (f" · 배포 커밋: `{app[:7]}`" if app else " · 배포 커밋: 확인되지 않음"))
        shots = []
        for field, label in (("observed", "처음 발견한 화면"), ("repeated", "재실행 화면")):
            url = save_screenshot(key, directory, candidate.get(field))
            if url:
                shots.extend([f"### {label}", "", f"![{label}]({url})", ""])
        if shots:
            lines.extend(["", *shots])
    lines += ["", f"<!-- {MARKER}{key} -->"]
    return title, "\n".join(lines)


def main(paths):
    grouped = findings(paths)
    if not grouped:
        print("publish: 게시할 재현 기록 없음")
        return
    if api("user")["login"] != ACCOUNT:
        raise SystemExit(f"이슈 발행에는 {ACCOUNT} 계정이 필요합니다.")
    known = existing_issues()
    for key, finding in grouped.items():
        previous = known.get(key)
        if previous and already_handled(previous):
            continue
        title, body = render(key, finding, previous, upload)
        issue = api(f"repos/{REPO}/issues", "POST", {"title": title, "body": body})
        print(f"publish: {issue['html_url']} {title}")


if __name__ == "__main__":
    if sys.argv[1:] == ["--issue-exclusions"]:
        for exclusion in issue_exclusions(existing_issues()):
            print(exclusion)
        raise SystemExit(0)
    if len(sys.argv) < 2:
        raise SystemExit("usage: publish-issues.py RESULT_JSON... | --issue-exclusions")
    main(sys.argv[1:])
