import base64
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import auth_config
import deploy
from release import APPS

ROOT = Path(__file__).resolve().parents[1]


def release():
    return {
        'schema': 1,
        'apps': {app: dict(revision='1' * 40, digest='sha256:' + 'a' * 64, contract=1) for app in APPS},
        'authentication': dict(digest='sha256:' + 'a' * 64, revision='b' * 40),
    }


class ScopeGatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not shutil.which('openssl'):
            raise unittest.SkipTest('OpenSSL is required')
        key = subprocess.check_output(['openssl', 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072'],
                                      stderr=subprocess.DEVNULL)
        cls.values = dict(DOMAIN='ci.example.org', HAWK_AUTH_SLACK_CLIENT_ID='123.456',
                          HAWK_AUTH_SLACK_TEAM_ID='TAPPROVED', HAWK_AUTH_SLACK_CLIENT_SECRET='a' * 32,
                          HAWK_AUTH_SIGNING_KEY_BASE64=base64.b64encode(key).decode())

    def render(self, upstream):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / 'auth'
            auth_config.prepare(ROOT, directory, self.values, upstream)
            return (directory / 'Caddyfile').read_text(), (directory / 'Caddyfile.maintenance').read_text()

    def test_scope_site_is_rendered_only_with_an_upstream(self):
        config, maintenance = self.render(None)
        for text in (config, maintenance):
            self.assertNotIn('scope.', text)
            self.assertNotIn('__SCOPE', text)
        self.assertIn('learn.ci.example.org {', config)
        config, maintenance = self.render('10.88.0.2:8750')
        self.assertIn('scope.ci.example.org {', config)
        self.assertIn('trust login redirect uri domain exact scope.ci.example.org path prefix /', config)
        self.assertEqual(config.count('reverse_proxy 10.88.0.2:8750'), 2)
        self.assertIn('@scopeSignIn path /tokens /oauth/authorize', config)
        self.assertIn('scope.ci.example.org {', maintenance)
        self.assertNotIn('__SCOPE_UPSTREAM__', config)
        self.assertNotIn('__DOMAIN__', config)

    def test_bad_upstream_fails_before_files_exist(self):
        for upstream in ('10.88.0.2', 'hawk-scope:8750', '10.88.0.2:8750 {', '10.88.0.2; rm:8750', ''):
            with self.subTest(upstream=upstream), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp) / 'auth'
                with self.assertRaises(ValueError):
                    auth_config.prepare(ROOT, directory, self.values, upstream)
                self.assertFalse(directory.exists())


class ScopeDeployTests(unittest.TestCase):
    def outputs(self):
        data = release()
        outputs = [json.dumps({'services': {app: {'environment': {}} for app in APPS}})]
        for app in APPS:
            outputs += [data['apps'][app]['revision'], json.dumps(dict(name=app, schema=1, required_env=[], optional_env=[]))]
        return outputs + ['b' * 40]

    def deploy(self, **env):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        stack = Path(temp.name)
        target = stack / 'target'
        (target / 'releases').mkdir(parents=True)
        (target / 'releases/production.json').write_text(json.dumps(release()))
        (stack / '.deploy').mkdir()
        request = dict(suite_sha='1' * 40, env=dict(
            DOMAIN='example.org', TOKEN_ENCRYPTION_KEY='key', HAWK_BOT_TOKEN_ENCRYPTION_KEY='bot',
            HAWK_BOT_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64='google', BACKUP_ENCRYPTION_KEY='b' * 44, **env))
        runs = []
        with patch.object(deploy, 'output', side_effect=self.outputs()), \
                patch.object(deploy, 'run', side_effect=lambda args, **kw: runs.append(args)), \
                patch.object(deploy, 'prepare_auth', return_value={}) as prepare_auth, \
                patch.object(deploy.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)), \
                patch.object(deploy, 'backup', return_value=None), \
                patch.object(deploy, 'check_containers'):
            deploy.main(stack, target, request)
        verify = next(args for args in runs if 'verify-authentication.py' in str(args))
        return prepare_auth.call_args.args[3], verify

    def test_address_routes_and_checks_scope(self):
        upstream, verify = self.deploy(HAWK_SCOPE_ADDRESS='10.88.0.2')
        self.assertEqual(upstream, '10.88.0.2:8750')
        self.assertEqual(verify[-1], '--scope')

    def test_no_address_leaves_scope_out(self):
        for env in ({}, {'HAWK_SCOPE_ADDRESS': ''}):
            with self.subTest(env=env):
                upstream, verify = self.deploy(**env)
                self.assertIsNone(upstream)
                self.assertNotIn('--scope', verify)


if __name__ == '__main__':
    unittest.main()
