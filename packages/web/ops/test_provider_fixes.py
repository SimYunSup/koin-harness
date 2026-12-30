import datetime
import hashlib
import json
import os
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


class ProviderFixTest(unittest.TestCase):
    def setUp(self):
        self.now = datetime.datetime(2026, 12, 30, tzinfo=datetime.timezone.utc)
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.addCleanup(os.umask, os.umask(0o077))
        self.root = Path(work.name)
        self.sha = 'd' * 40
        self.f = runpy.run_path(str(Path(__file__).with_name('fix-findings.py')))
        self.state = self.root / 'receipts.json'
        self.issue = {'number': 216, 'user': {'login': 'whatever-thinking-ai'}, 'state': 'open',
                      'created_at': '2026-12-16T00:00:00Z', 'assignees': [],
                      'body': '이전 화면 근거\n\n## Cloudflare Workers Issues · koin-web\n\n- 오류 분류: HTTP 500'}
        self.receipt = {'number': 216, 'source': 'cloudflare', 'app': 'web', 'project': 'koin-web'}
        self.receipts = {216: self.receipt}
        self.reopened = []
        self.links = []
        self.pulls = []
        self.issues = [self.issue]
        self.generated = Mock()
        self.collected = Mock(return_value='candidate')
        self.published = Mock(return_value={'status': 'published', 'url': 'https://github.com/BCSDLab/BCSD_united/pull/444'})
        self.stubs = dict(gh_api=self.api, STATE=self.state, WORK=self.root / 'attempts', MAX_ATTEMPTS=1,
                          log=Mock(), provider_receipts=lambda: self.receipts, bot_issues=lambda: self.issues,
                          prepare=lambda work: self.sha, generate=self.generated, collect=self.collected,
                          publish=self.published)
        changes = patch.dict(self.f['provider_fixes'].__globals__, self.stubs)
        changes.start()
        self.addCleanup(changes.stop)
        runtime = patch('subprocess.run')
        runtime.start()
        self.addCleanup(runtime.stop)

    def api(self, path, body=None):
        if path == 'user':
            return {'login': 'whatever-thinking-ai'}
        if path.endswith('git/ref/heads/develop'):
            return {'object': {'sha': self.sha}}
        if '/pulls?' in path:
            return self.pulls
        if path == 'graphql':
            return {'data': {'repository': {'issue': {
                'timelineItems': {'nodes': self.reopened},
                'closedByPullRequestsReferences': {'nodes': self.links, 'pageInfo': {'hasNextPage': False}},
            }}}}
        raise AssertionError(path)

    def run_once(self, **kwargs):
        return self.f['provider_fixes'](self.now, **kwargs)

    def test_at_fourteen_days_publish_once_using_only_a_pinned_receipt_then_skip_same_revision(self):
        self.assertEqual(self.run_once(check_only=True), 0)
        self.generated.assert_not_called()
        self.assertFalse(self.state.exists())
        self.assertEqual(self.run_once(), 0)
        self.now += datetime.timedelta(days=1)
        self.assertEqual(self.run_once(), 0)
        self.published.assert_called_once()
        work, filename, candidate, number = self.published.call_args.args
        self.assertEqual((candidate, number), (None, 216))
        self.assertEqual(json.loads(filename.read_text()), dict(self.receipt, appSha=self.sha, kind='provider-issue',
                         bodySha256=hashlib.sha256(self.issue['body'].encode()).hexdigest()))
        self.collected.assert_called_once_with(work, self.sha, 'web')
        self.assertIn('published', json.loads(self.state.read_text())['provider-issue-216']['result'])

    def test_younger_closed_assigned_foreign_or_unbound_issues_cannot_start_repairs(self):
        for changes in [{'created_at': '2026-12-16T00:00:01Z'}, {'created_at': 'invalid'},
                        {'state': 'closed'}, {'assignees': [{'login':'maintainer'}]}, {'pull_request': {}},
                        {'user': {'login': 'someone-else'}}, {'number': 42},
                        {'body': '## Sentry · koin-united-preview'}, {'body': 'manual instructions'}]:
            with self.subTest(changes=changes):
                self.issues = [dict(self.issue, **changes)]
                self.assertEqual(self.run_once(), 0)
        self.generated.assert_not_called()
        self.published.assert_not_called()
        self.assertFalse(self.state.exists())

    def test_normal_single_and_grouped_responses_never_trigger_repairs_but_mixed_failures_do(self):
        header = '## Cloudflare Workers Issues · koin-web\n\n'
        old = ('**재현됨** — 운영 GET /store/133 → 404, GET /api/shops/133 → 404. '
               'API 오류 원문 일치. 없는 상점을 notFound로 처리하는 경로입니다.')
        current = '**정상 동작** — 운영 GET /articles/42 → 404, GET /api/v2/articles/42 → 404. API 오류 원문 일치.'
        shop = f'| `GET /store/133` | 404 | `존재하지 않는 상점입니다. shopId: 133` | {old} | — |'
        article = f'| `GET /articles/42` | 404 | `게시글이 존재하지 않습니다. articleId: 42` | {current} | — |'
        for proof in [old, current, shop + '\n' + article]:
            self.issue['body'] = header + proof
            self.assertEqual(self.run_once(), 0)
        self.generated.assert_not_called()
        self.assertFalse(self.state.exists())
        for proof in [old.replace('shops/133', 'shops/13'), current.replace('→ 404', '→ 500'),
                      current.replace('/v2/articles/', '/shops/'), '| `malformed`', old.replace('재현됨', '확인 불가')]:
            self.assertEqual(self.f['actionable_evidence'](header + proof), header + proof)
        self.issue['body'] = header + shop + '\n| `경로 미기록` | — | `Invalid time value` | **확인 불가** | — |'
        self.assertEqual(self.run_once(), 0)
        text = self.generated.call_args.args[1]
        self.assertIn('Invalid time value', text)
        self.assertNotIn('/store/133', text)
        self.published.assert_called_once()

    def test_latest_reopening_and_linked_or_preexisting_pr_block_generation(self):
        self.reopened = [{'createdAt': '2026-12-29T23:59:59Z'}]
        self.run_once()
        self.reopened = []
        for state in ['OPEN', 'MERGED']:
            self.links = [{'state': state}]
            self.run_once()
        self.links = []
        self.pulls = [{'number': 440, 'state': 'closed'}]
        self.run_once()
        self.generated.assert_not_called()
        self.assertFalse(self.state.exists())

    def test_sentry_attempt_is_scoped_and_failed_verification_never_records_a_pr(self):
        self.receipts = {216: dict(self.receipt, source='sentry', project='koin-united-preview')}
        self.issue['body'] = '## Sentry · koin-united-preview\n\n- 오류 분류: 브라우저 TypeError'
        self.published.side_effect = RuntimeError('regression still fails')
        self.assertEqual(self.run_once(), 1)
        self.assertIn('sentry', self.generated.call_args.args[1])
        self.assertTrue(self.generated.call_args.kwargs['provider'])
        self.assertEqual(json.loads(self.state.read_text())['provider-issue-216']['result'],
                         'refused: regression still fails')

    def test_api_report_picks_api_regressions_and_publisher_does_not_receive_stage_arguments(self):
        self.receipts = {216: dict(self.receipt, app='api', project='koin-api')}
        self.issue['body'] = '## Cloudflare Workers Issues · koin-api\n\n- 오류 분류: HTTP 500'
        self.run_once()
        self.assertEqual(self.collected.call_args.args[-1], 'api')
        work, report, index, number = self.published.call_args.args
        docker = Mock(return_value=(0, '{"status":"published"}', ''))
        with patch.dict(self.f['publish'].__globals__, {'docker': docker}), patch('os.stat') as stat:
            stat.return_value.st_gid = 1
            self.f['publish'](work, report, index, number)
        args = docker.call_args.args[0]
        self.assertNotIn('--candidate', args)
        self.assertNotIn('--issue', args)
