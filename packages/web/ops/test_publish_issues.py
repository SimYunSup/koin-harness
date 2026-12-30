import json
from pathlib import Path
import runpy
import tempfile
import unittest

PUBLISH = runpy.run_path(str(Path(__file__).with_name('publish-issues.py')))


class IssueEvidenceTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'result.json'
        self.candidate = {
            'entry': '/room/2', 'view': '/articles', 'status': 'reproduced', 'replay': 'matched',
            'signature': 'intent-destination-mismatch', 'expected': 'search-field',
            'observed': '01-observed-1.png', 'repeated': '02-replay-1.png',
        }
        self.report = {
            'target': PUBLISH['TARGET'], 'environment': 'stage', 'access': 'authenticated',
            'viewport': 'desktop', 'runId': '709e1540-ecef-4a2a-a83e-fb675ceb18bc',
            'startedAt': '2026-12-07T11:30:03.357Z', 'harnessSha': 'f7d019b', 'appSha': None,
            'candidates': [self.candidate],
        }

    def findings(self):
        self.path.write_text(json.dumps(self.report), encoding='utf-8')
        return PUBLISH['findings']([self.path])

    def test_legacy_report_cannot_file_an_issue_without_the_click(self):
        self.assertEqual(self.findings(), {})
        self.candidate['reproduction'] = {'steps': [], 'capabilities': [], 'surfaces': ['housing']}
        self.assertEqual(self.findings(), {})

    def test_issue_identifies_action_and_destination_with_authenticated_screenshots(self):
        click = {'action': 'click', 'from': '/room', 'to': '/articles', 'occurrence': 2,
                 'control': {'intent': 'search', 'role': 'button', 'region': 'content'}}
        self.candidate['reproduction'] = {'steps': [click], 'capabilities': [], 'surfaces': ['notice']}
        (key, finding), = self.findings().items()
        _, body = PUBLISH['render'](key, finding, None, lambda _, directory, name: f'https://example.test/{name}')
        self.assertIn('[/room/2](https://stage.koreatech.in/room/2)', body)
        self.assertIn('본문의 검색 버튼 클릭 (같은 유형 중 2번째): `/room` → `/articles`', body)
        self.assertIn('기대: 검색 입력란이 표시됩니다.', body)
        self.assertIn('실제: `/articles`', body)
        self.assertIn('배포 커밋: 확인되지 않음', body)
        self.assertIn('확인되지 않은 요소: 검색 입력란을 찾지 못했습니다.', body)
        self.assertIn('![처음 발견한 화면](https://example.test/01-observed-1.png)', body)
        self.assertIn('![재실행 화면](https://example.test/02-replay-1.png)', body)
        click['to'] = '/articles?q=private-value'
        self.assertEqual(self.findings(), {})

    def test_direct_entry_finding_does_not_require_a_click(self):
        self.candidate.update(signature='anonymous-protected-screen', expected=None, view='/setting')
        self.candidate['reproduction'] = {'steps': [], 'capabilities': [], 'surfaces': ['settings']}
        self.assertEqual(len(self.findings()), 1)
        self.report['access'] = 'anonymous'
        (key, finding), = self.findings().items()
        _, body = PUBLISH['render'](key, finding, None, lambda _, directory, name: f'https://example.test/{name}')
        self.assertIn('![처음 발견한 화면](https://example.test/01-observed-1.png)', body)

    def test_anonymous_issue_embeds_both_observed_and_replayed_screenshots(self):
        self.report['access'] = 'anonymous'
        self.candidate.update(signature='rendered-error-boundary', expected=None, view='/room')
        self.candidate['reproduction'] = {'steps': [], 'capabilities': [], 'surfaces': []}
        (key, finding), = self.findings().items()
        _, body = PUBLISH['render'](key, finding, None, lambda _, directory, name: f'https://example.test/{name}')
        self.assertIn('![처음 발견한 화면](https://example.test/01-observed-1.png)', body)
        self.assertIn('![재실행 화면](https://example.test/02-replay-1.png)', body)


    def test_korean_catalogue_entry_files_an_issue_with_an_encoded_link(self):
        self.candidate.update(signature='uncaught-error-reported', expected=None, view='/auth/findpw/:page',
                              entry='/auth/findpw/계정인증')
        self.candidate['reproduction'] = {'steps': [], 'capabilities': [], 'surfaces': []}
        self.candidate['errors'] = [{'type': 'TypeError', 'message': "Cannot read properties of undefined (reading `id`)\nat x",
                                     'location': '/assets/timetable-abc.js:1:2345', 'function': 'Timetable'}]
        (key, finding), = self.findings().items()
        title, body = PUBLISH['render'](key, finding, None, lambda *_: None)
        self.assertEqual(title, '[Stage 탐색] /auth/findpw/:page: 처리되지 않은 스크립트 오류가 발생합니다')
        self.assertIn("- 오류: `TypeError: Cannot read properties of undefined (reading 'id') at x`", body)
        self.assertIn('  - 위치: `/assets/timetable-abc.js:1:2345` (`Timetable`)', body)
        self.assertNotIn('- 뜻:', body)
        self.candidate['errors'] = [{'type': 'Error', 'message': 'Minified React error #418; visit https://react.dev/errors/418'}]
        (key, finding), = self.findings().items()
        _, body = PUBLISH['render'](key, finding, None, lambda *_: None)
        self.assertIn('  - 뜻: 서버가 그린 화면과 브라우저가 그린 화면이 달라 하이드레이션에 실패했습니다.', body)
        self.assertIn('[/auth/findpw/계정인증](https://stage.koreatech.in/auth/findpw/%EA%B3%84%EC%A0%95%EC%9D%B8%EC%A6%9D)', body)
        self.candidate['entry'] = '/auth/findpw/x)(y'
        self.assertEqual(self.findings(), {})

    def test_pinned_app_frames_and_same_run_dev_summary_only(self):
        sha = self.report['appSha'] = 'a' * 40
        self.candidate.update(signature='uncaught-error-reported', reproduction={'steps': []}, errors=[{
            'location': '/assets/index.js:1:999', 'frames': [
                {'original': 'apps/web/src/routes/timetable.tsx:23:7'},
                {'original': 'apps/web/src/../private.ts:1:2'},
                {'original': 'node_modules/react/private.ts:4:1'},
            ],
        }])
        dev = {'schemaVersion': 1, 'appSha': sha, 'candidate': 1, 'runId': self.report['runId'],
               'status': 'completed', 'hydration': True, 'diagnostics': ['private']}
        (key, finding), = self.findings().items()
        for run_id in (self.report['runId'], 'another-run'):
            dev['runId'] = run_id
            self.path.with_name('dev-replay-1.json').write_text(json.dumps(dev), encoding='utf-8')
            _, body = PUBLISH['render'](key, finding, None, lambda *_: None)
            self.assertIn(f'/blob/{sha}/apps/web/src/routes/timetable.tsx#L23', body)
            self.assertIn('/assets/index.js:1:999', body)
            self.assertNotIn('private', body)
            self.assertEqual('하이드레이션 불일치 확인' in body, run_id == self.report['runId'])

    def test_only_open_issues_with_exact_paths_exclude_screens(self):
        issues = {
            'a': {'state': 'open', 'title': '[Stage 탐색] /room: 오류'},
            'b': {'state': 'closed', 'title': '[Stage 탐색] /cafeteria: 오류'},
            'c': {'state': 'open', 'title': '[Stage 탐색] /room/:page: 오류'},
            'd': {'state': 'open', 'title': '[Stage 탐색] /: 오류'},
            'e': {'state': 'open', 'title': 'Different issue'},
        }
        self.assertEqual(PUBLISH['open_issue_routes'](issues), ['/', '/room'])

    def test_open_and_dismissed_signatures_do_not_hide_other_regressions_on_dynamic_routes(self):
        dismissed = PUBLISH['issue_key']('horizontal-page-overflow', '/clubs/edit/:page')
        active = PUBLISH['issue_key']('uncaught-error-reported', '/timetable')
        completed = PUBLISH['issue_key']('navigation-did-not-complete', '/clubs/edit/:page')
        issues = {
            dismissed: {'state': 'closed', 'state_reason': 'not_planned',
                        'title': '[Stage 탐색] /clubs/edit/:page: 가로 스크롤'},
            active: {'state': 'open', 'title': '[Stage 탐색] /timetable: 시간표 오류'},
            completed: {'state': 'closed', 'state_reason': 'completed'},
        }
        self.assertEqual(set(PUBLISH['issue_exclusions'](issues)), {'/timetable', active, '6be48c7c31389804'})

    def test_legacy_screen_field_must_match_the_issue_marker(self):
        signature = 'horizontal-page-overflow'
        issues = {}
        for view, tagged_view in [('/clubs/new', '/clubs/new'), ('/room', '/shop'), ('/clubs/edit/:page', '/clubs/edit/:page')]:
            key = PUBLISH['issue_key'](signature, tagged_view)
            issues[key] = {
                'state': 'open',
                'title': f'[Stage 탐색] {view} 화면에서 페이지가 가로로 넘칩니다',
                'body': f'- 화면: `{view}`\n- 판정: `{signature}`: 페이지가 가로로 넘칩니다.',
            }
        self.assertEqual(PUBLISH['open_issue_routes'](issues), ['/clubs/new'])


if __name__ == '__main__':
    unittest.main()
