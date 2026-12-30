from datetime import datetime, timezone
from functools import partial
import json
import os
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


class StageFixTest(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.addCleanup(os.umask, os.umask(0o077))
        self.root = Path(workspace.name)
        self.fixer = runpy.run_path(str(Path(__file__).with_name('fix-findings.py')))
        self.main = partial(self.fixer['main'], now=datetime(2026, 12, 21, tzinfo=timezone.utc))
        self.sha = 'a' * 40
        self.current = self.root / 'current.json'
        self.evidence = self.root / 'evidence.json'
        self.state = self.root / 'receipts.json'
        self.key = 'a8b1c5be4aac2c31'
        self.report = {
            'target': 'https://stage.koreatech.in', 'environment': 'stage', 'runId': 'first',
            'appSha': self.sha, 'access': 'authenticated', 'viewport': 'mobile',
            'status': 'reproduced', 'startedAt': '2026-12-15T03:30:00Z',
            'candidates': [{'signature': 'uncaught-error-reported', 'view': '/timetable',
                            'entry': '/timetable', 'status': 'reproduced', 'replay': 'matched'}],
        }
        self.current.write_text(json.dumps(dict(self.report, status='no-candidates', candidates=[])))
        self.evidence.write_text(json.dumps(self.report))
        self.generate = Mock(side_effect=RuntimeError('no verified correction'))
        self.prepare = Mock(return_value=self.sha)
        self.github = Mock(side_effect=lambda path: {'login': 'whatever-thinking-ai'} if path == 'user'
                           else {'object': {'sha': self.sha}})
        overrides = dict(STATE=self.state, WORK=self.root / 'work', log=Mock(), gh_api=self.github,
                         open_issues=lambda now: {self.key: {'number': 213}},
                         has_pull=lambda key: [], has_linked_fix=lambda number: False,
                         prepare=self.prepare, generate=self.generate)
        inspect = patch('subprocess.run')
        inspect.start()
        self.addCleanup(inspect.stop)
        replacements = patch.dict(self.fixer['main'].__globals__, overrides)
        replacements.start()
        self.addCleanup(replacements.stop)

    def test_rejected_fix_is_not_retried_on_a_new_day_or_another_run_of_the_same_deployment(self):
        self.assertEqual(self.main(self.current, [self.evidence]), 1)
        state = json.loads(self.state.read_text())
        self.assertEqual(state[self.key]['attemptedShas'], [self.sha])
        self.assertEqual(state[self.key]['runId'], 'first')
        state[self.key]['date'] = '2026-12-16'
        self.state.write_text(json.dumps(state))
        self.evidence.write_text(json.dumps(dict(self.report, runId='later')))
        self.assertEqual(self.main(self.current, [self.evidence]), 0)
        self.generate.assert_called_once()
        self.prepare.assert_called_once()

    def test_old_deployments_unmatched_replays_and_missing_sha_do_not_start_a_fix(self):
        for changes in [{'appSha': 'b'*40}, {'appSha': None}, {'status': 'suspected'},
                        {'candidates': [dict(self.report['candidates'][0], replay='diverged')]}]:
            self.evidence.write_text(json.dumps(dict(self.report, **changes)))
            self.assertEqual(self.main(self.current, [self.evidence]), 0)
        self.current.write_text(json.dumps(dict(self.report, appSha=None)))
        self.assertEqual(self.main(self.current, [self.evidence]), 0)
        self.prepare.assert_not_called()
        self.generate.assert_not_called()
        self.assertFalse(self.state.exists())

    def test_legacy_receipt_does_not_replay_the_archive_but_allows_fresh_evidence(self):
        prior = {self.key: {'date': '2026-12-16', 'issue': 213, 'result': 'refused'}}
        self.state.write_text(json.dumps(prior))
        self.assertEqual(self.main(self.current, [self.evidence]), 0)
        self.generate.assert_not_called()
        self.evidence.write_text(json.dumps(dict(self.report, startedAt='2026-12-20T00:04:00Z')))
        self.assertEqual(self.main(self.current, [self.evidence]), 1)
        self.generate.assert_called_once()

    def test_new_deployment_requires_new_reproduction_and_obeys_the_daily_limit(self):
        pending = self.fixer['pending_issues']
        issues = {self.key: {'number': 213}}
        prior = {self.key: {'date': '2026-12-16', 'issue': 213, 'attemptedShas': ['b'*40, 'c'*40]}}
        self.assertEqual(pending(issues, prior, self.sha, '2026-12-16'), {})
        self.assertEqual(pending(issues, prior, 'b'*40, '2026-12-17'), {})
        self.assertEqual(pending(issues, prior, self.sha, '2026-12-17'), issues)

    def test_develop_moving_before_or_during_clone_does_not_consume_an_attempt(self):
        self.github.side_effect = [{'login':'whatever-thinking-ai'}, {'object':{'sha':'b'*40}},
                                   {'login':'whatever-thinking-ai'}, {'object':{'sha':self.sha}}]
        self.assertEqual(self.main(self.current, [self.evidence]), 0)
        self.prepare.assert_not_called()
        self.prepare.return_value = 'b' * 40
        self.assertEqual(self.main(self.current, [self.evidence]), 0)
        self.generate.assert_not_called()
        self.assertFalse(self.state.exists())
