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
from release import APPS, LOG_LINK_IMAGE

ROOT = Path(__file__).resolve().parents[1]
PEER = 'x' * 42 + 'A='
PRIVATE = 'y' * 42 + 'w='


def release(authenticated=True):
    data = {
        'schema': 1,
        'apps': {app: dict(revision='1' * 40, digest='sha256:' + 'a' * 64, contract=1) for app in APPS},
    }
    if authenticated:
        data['authentication'] = dict(digest='sha256:' + 'a' * 64, revision='b' * 40)
    return data


class LogsGatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not shutil.which('openssl'):
            raise unittest.SkipTest('OpenSSL is required')
        key = subprocess.check_output(['openssl', 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072'],
                                      stderr=subprocess.DEVNULL)
        cls.values = dict(DOMAIN='ci.example.org', HAWK_AUTH_SLACK_CLIENT_ID='123.456',
                          HAWK_AUTH_SLACK_TEAM_ID='TAPPROVED', HAWK_AUTH_SLACK_CLIENT_SECRET='a' * 32,
                          HAWK_AUTH_SIGNING_KEY_BASE64=base64.b64encode(key).decode())

    def render(self, logs):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / 'auth'
            auth_config.prepare(ROOT, directory, self.values, logs=logs)
            return (directory / 'Caddyfile').read_text(), (directory / 'Caddyfile.maintenance').read_text()

    def test_logs_site_is_rendered_only_with_the_link(self):
        config, maintenance = self.render(False)
        for text in (config, maintenance):
            self.assertNotIn('logs.', text)
            self.assertNotIn('hawk-log-server-link', text)
        self.assertIn('learn.ci.example.org {', config)
        config, maintenance = self.render(True)
        self.assertIn('logs.ci.example.org {', config)
        self.assertIn('trust login redirect uri domain exact logs.ci.example.org path prefix /', config)
        self.assertEqual(config.count('reverse_proxy hawk-log-server-link:8750'), 2)
        site = config.split('logs.ci.example.org {', 1)[1].split('handle_errors', 1)[0]
        browser = site.split('@logsBrowser {', 1)[1].split('}', 1)[0]
        self.assertIn('method POST', browser)
        self.assertIn('header Cookie *', browser)
        self.assertIn('not header Authorization *', browser)
        self.assertEqual(browser.split('path ', 1)[1].splitlines()[0].split(), ['/api/*'])
        self.assertLess(site.index('route @logsBrowser'), site.index('route @logsApi'))
        fallback = site.split('route @logsApi {', 1)[1].split('}', 1)[1]
        self.assertIn('authorize with suite', fallback)
        self.assertIn('import logs-signin-proxy', fallback)
        self.assertNotIn('respond ', site)
        quack = config.split('@logsQuack {', 1)[1].split('}', 1)[0]
        self.assertIn('method POST', quack)
        self.assertEqual(config.count('reverse_proxy hawk-log-server-link:9494'), 1)
        route = config.split('route @logsQuack {', 1)[1].split('}', 1)[0]
        self.assertIn('reverse_proxy hawk-log-server-link:9494', route)
        self.assertIn('header_up -Cookie', route)
        self.assertIn('header_up -X-Hawk-Identity', route)
        api = config.split('@logsApi path ', 1)[1].splitlines()[0].split()
        self.assertEqual(set(api), {
            '/api/*', '/health', '/align', '/manifest', '/receive', '/mcp',
            '/oauth/token', '/oauth/register', '/.well-known/*',
        })
        self.assertIn('logs.ci.example.org {', maintenance)
        self.assertNotIn('__DOMAIN__', config)


class LogsDeployTests(unittest.TestCase):
    def outputs(self):
        data = release()
        outputs = [json.dumps({'services': {app: {'environment': {}} for app in APPS}})]
        for app in APPS:
            outputs += [data['apps'][app]['revision'], json.dumps(dict(name=app, schema=1, required_env=[], optional_env=[]))]
        return outputs + ['b' * 40]

    def deploy(self, data=None, **env):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        stack = Path(temp.name)
        target = stack / 'target'
        (target / 'releases').mkdir(parents=True)
        (target / 'releases/production.json').write_text(json.dumps(data or release()))
        (stack / '.deploy').mkdir()
        request = dict(suite_sha='1' * 40, env=dict(
            DOMAIN='example.org', TOKEN_ENCRYPTION_KEY='key', HAWK_BOT_TOKEN_ENCRYPTION_KEY='bot',
            HAWK_BOT_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64='google', BACKUP_ENCRYPTION_KEY='b' * 44, **env))
        runs = []
        with patch.object(deploy, 'output', side_effect=self.outputs()), \
                patch.object(deploy, 'run', side_effect=lambda args, **kw: runs.append(args)), \
                patch.object(deploy, 'prepare_auth', return_value={'HAWK_AUTH_PUBLIC_KEY_BASE64': 'UFVCTElDLUtFWQ=='}) as prepare_auth, \
                patch.object(deploy.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, PEER + '\t1704067200\n')), \
                patch.object(deploy, 'backup', return_value=None), \
                patch.object(deploy, 'carry_over_learn_progress', return_value=False), \
                patch.object(deploy, 'check_containers') as check:
            deploy.main(stack, target, request)
        pull = next(args for args in runs if 'pull' in args)
        verify = next(args for args in runs if 'verify-authentication.py' in str(args))
        config = next((stack / '.deploy/config').iterdir())
        wireguard = config / 'logs-link/wg0.conf'
        return dict(logs=prepare_auth.call_args.kwargs['logs'], pull=pull, verify=verify,
                    link=check.call_args.args[3], env=(config / 'stack.env').read_text(),
                    endpoint=(wireguard.parent / 'endpoint').read_text().strip() if wireguard.exists() else None,
                    wireguard=wireguard.read_text() if wireguard.exists() else None)

    def test_peer_deploys_the_link_and_routes_logs(self):
        result = self.deploy(HAWK_LOG_WG_PEER=PEER, HAWK_LOG_WG_PRIVATE_KEY=PRIVATE,
                             HAWK_LOG_WG_ENDPOINT='my-home.example.org:51820')
        self.assertEqual(result['endpoint'], 'my-home.example.org:51820')
        self.assertNotIn('ListenPort', result['wireguard'])
        self.assertNotIn('Endpoint', result['wireguard'])
        self.assertNotIn('my-home.example.org', result['env'])
        self.assertTrue(result['logs'])
        self.assertTrue(result['link'])
        self.assertTrue(any(Path(arg).as_posix().endswith('config/authentication/logs-link.yaml') for arg in result['pull']))
        self.assertEqual(result['verify'][-1], '--logs')
        self.assertIn(f'HAWK_LOG_LINK_IMAGE="{LOG_LINK_IMAGE}"', result['env'])
        self.assertIn('HAWK_LOG_LINK_CONFIG_DIR=', result['env'])
        # The private key reaches only the link's config.
        self.assertNotIn(PRIVATE, result['env'])
        self.assertIn('PrivateKey = ' + PRIVATE + '\n', result['wireguard'])
        self.assertIn('[Peer]\nPublicKey = ' + PEER + '\nAllowedIPs = 10.88.0.2/32\n', result['wireguard'])
        for port in (8750, 9494):
            self.assertIn(f'--dport {port} -j DNAT --to-destination 10.88.0.2:{port}\n', result['wireguard'])
            self.assertIn(f'-d 10.88.0.2 --dport {port} -j ACCEPT\n', result['wireguard'])

    def test_no_peer_leaves_the_link_and_logs_out(self):
        for env in ({}, {'HAWK_LOG_WG_PEER': ''}):
            with self.subTest(env=env):
                result = self.deploy(**env)
                self.assertFalse(result['logs'])
                self.assertFalse(result['link'])
                self.assertFalse(any('logs-link' in str(arg) for arg in result['pull']))
                self.assertNotIn('--logs', result['verify'])
                self.assertNotIn('HAWK_LOG_LINK_IMAGE', result['env'])
                self.assertIsNone(result['wireguard'])

    def test_bad_keys_or_no_authentication_fail_before_staging(self):
        cases = [
            (release(), dict(HAWK_LOG_WG_PEER=PEER)),
            (release(), dict(HAWK_LOG_WG_PEER=PEER, HAWK_LOG_WG_PRIVATE_KEY='y' * 42 + 'B=',
                             HAWK_LOG_WG_ENDPOINT='home.example.org:51820')),
            (release(), dict(HAWK_LOG_WG_PEER='10.88.0.2', HAWK_LOG_WG_PRIVATE_KEY=PRIVATE,
                             HAWK_LOG_WG_ENDPOINT='home.example.org:51820')),
            (release(authenticated=False), dict(HAWK_LOG_WG_PEER=PEER, HAWK_LOG_WG_PRIVATE_KEY=PRIVATE,
                                                HAWK_LOG_WG_ENDPOINT='home.example.org:51820')),
            *((release(), dict(HAWK_LOG_WG_PEER=PEER, HAWK_LOG_WG_PRIVATE_KEY=PRIVATE,
                              HAWK_LOG_WG_ENDPOINT=endpoint))
              for endpoint in ('', 'home:443', 'https://home:51820', 'home:51820\nPostUp = whoami', '.:51820')),
        ]
        for data, env in cases:
            with self.subTest(env=env), tempfile.TemporaryDirectory() as temp:
                stack = Path(temp)
                (stack / 'target/releases').mkdir(parents=True)
                (stack / 'target/releases/production.json').write_text(json.dumps(data))
                (stack / '.deploy').mkdir()
                request = dict(suite_sha='1' * 40, env=dict(
                    DOMAIN='example.org', TOKEN_ENCRYPTION_KEY='key', HAWK_BOT_TOKEN_ENCRYPTION_KEY='bot',
                    HAWK_BOT_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64='google', BACKUP_ENCRYPTION_KEY='b' * 44, **env))
                with patch.object(deploy, 'run') as run, self.assertRaises(ValueError):
                    deploy.main(stack, stack / 'target', request)
                run.assert_not_called()
                self.assertFalse((stack / '.deploy/config').exists())

    def test_containers_include_the_link_only_when_deployed(self):
        data = release()
        rows = [{'Service': svc, 'State': 'running', 'Health': 'healthy', 'ID': svc} for svc in ['caddy', *APPS]]
        link = rows + [{'Service': 'hawk-log-server-link', 'State': 'running', 'Health': 'healthy', 'ID': 'link'}]
        with patch.object(deploy, 'output', side_effect=[json.dumps(rows)] + ['same'] * 2 * (len(APPS) + 1)):
            deploy.check_containers(['compose'], data, authenticated=True)
        with patch.object(deploy, 'output', side_effect=[json.dumps(link)] + ['same'] * 2 * (len(APPS) + 2)) as output:
            deploy.check_containers(['compose'], data, authenticated=True, link=True)
        self.assertIn(['docker', 'image', 'inspect', '--format', '{{.Id}}', LOG_LINK_IMAGE],
                      [call.args[0] for call in output.call_args_list])
        with patch.object(deploy, 'output', return_value=json.dumps(rows)), \
                self.assertRaisesRegex(ValueError, 'missing or unexpected containers'):
            deploy.check_containers(['compose'], data, authenticated=True, link=True)


if __name__ == '__main__':
    unittest.main()
