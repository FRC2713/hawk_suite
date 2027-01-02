#!/usr/bin/env python3
"""Apply a staged release. Called only by the restricted launcher."""
import base64
import json
from contextlib import contextmanager
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timezone
from release import APPS, DATABASES, LOG_LINK, LOG_LINK_IMAGE, image, sidecar_image, validate, auth_image
from auth_config import prepare as prepare_auth, prepare_link
from backup_auth import backup_tag

WIREGUARD_KEY = re.compile(r'[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=\Z')
DNS_LABEL = r'[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
WIREGUARD_ENDPOINT = re.compile(rf'{DNS_LABEL}(?:\.{DNS_LABEL})*:51820')


def logs_link(values, release):
    """Whether this suite runs the WireGuard link to Hawk Log Server and routes
    logs.<domain> through it. Hawk Log Server installs its own releases; its
    hawk-log-server-link command prints both values (docs/hawk-log-server.md)."""
    if not values.get('HAWK_LOG_WG_PEER'):
        return False
    for name in ('HAWK_LOG_WG_PEER', 'HAWK_LOG_WG_PRIVATE_KEY'):
        if not WIREGUARD_KEY.fullmatch(values.get(name, '')):
            raise ValueError(f'{name} must be a WireGuard key, as hawk-log-server-link prints it')
    endpoint = values.get('HAWK_LOG_WG_ENDPOINT', '')
    if len(endpoint) > 253 + len(':51820') or not WIREGUARD_ENDPOINT.fullmatch(endpoint):
        raise ValueError('HAWK_LOG_WG_ENDPOINT must be the home DNS name or IPv4 address followed by :51820')
    if 'authentication' not in release:
        raise ValueError('HAWK_LOG_WG_PEER needs authentication in the release')
    return True


def last_handshake(compose, peer):
    """Report the configured peer's last handshake without gating a Suite deploy."""
    command = compose + ['exec', '-T', LOG_LINK, 'wg', 'show', 'wg0', 'latest-handshakes']
    try:
        # Compose may have just replaced the link. Allow one 25s keepalive interval.
        for attempt in range(7):
            if attempt:
                time.sleep(5)
            result = subprocess.run(command, capture_output=True, text=True, check=True, timeout=5)
            key, timestamp = result.stdout.split()
            if key != peer or not timestamp.isdecimal():
                return 'unavailable'
            if int(timestamp):
                return datetime.fromtimestamp(int(timestamp), timezone.utc).isoformat()
        return 'never'
    except (OSError, subprocess.SubprocessError, ValueError, OverflowError):
        return 'unavailable'


@contextmanager
def registry_credentials(auth):
    """Keep the runner token in a private temporary Docker config, never .env."""
    if auth is None:
        yield
        return
    if (not isinstance(auth, dict) or set(auth) != {'username', 'token'}
            or not all(isinstance(value, str) and value and len(value) <= 4096
                       and not any(ord(char) <= 32 for char in value) for value in auth.values())
            or ':' in auth['username']):
        raise ValueError('invalid registry credentials')
    with tempfile.TemporaryDirectory(prefix='hawk-registry-') as directory:
        encoded = base64.b64encode((auth['username'] + ':' + auth['token']).encode()).decode()
        descriptor = os.open(Path(directory) / 'config.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, 'w') as file:
            json.dump({'auths': {'ghcr.io': {'auth': encoded}}}, file)
        previous = os.environ.get('DOCKER_CONFIG')
        os.environ['DOCKER_CONFIG'] = directory
        try:
            yield
        finally:
            if previous is None:
                os.environ.pop('DOCKER_CONFIG', None)
            else:
                os.environ['DOCKER_CONFIG'] = previous


def run(args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def output(args):
    return subprocess.check_output(args, text=True).strip()


def env_text(values):
    lines = []
    for name, value in values.items():
        if not re.fullmatch(r'[A-Z][A-Z0-9_]*', name) or not isinstance(value, str) or any(ord(c) < 32 for c in value):
            raise ValueError('invalid environment entry')
        lines.append(name + "=" + json.dumps(value, ensure_ascii=False).replace("$", "$$"))
    return '\n'.join(lines) + '\n'


def old_token(path):
    if not path.exists():
        return ''
    for line in path.read_text().splitlines():
        if line.startswith('TOKEN_ENCRYPTION_KEY='):
            value = line.split('=', 1)[1]
            if value.startswith(chr(34)):
                return json.loads(value).replace('$$', '$')
            if value.startswith("'") and value.endswith("'"):
                value = value[1:-1].replace("\\'", "'").replace('\\\\', '\\')
            return value
    return ''


def check_containers(compose, release, authenticated, link=False):
    raw = output(compose + ['ps', '--all', '--format', 'json'])
    # Compose versions emit either a JSON array or one JSON object per line.
    rows = json.loads(raw) if raw.startswith('[') else [json.loads(line) for line in raw.splitlines() if line]
    actual = {row['Service']: row for row in rows}
    sidecars = release.get('sidecars', {})
    if set(actual) != {'caddy', *APPS, *sidecars, *([LOG_LINK] if link else [])}:
        raise ValueError('missing or unexpected containers')
    for app, row in actual.items():
        if row['State'] != 'running' or (app != 'caddy' and row.get('Health') != 'healthy'):
            raise ValueError('container not ready: ' + app)
        if app in APPS or app in sidecars or authenticated:
            if app == 'caddy':
                ref = auth_image(release)
            elif app == LOG_LINK:
                ref = LOG_LINK_IMAGE
            elif app in sidecars:
                ref = sidecar_image(app, sidecars[app])
            else:
                ref = image(app, release['apps'][app])
            expected = output(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref])
            running = output(['docker', 'inspect', '--format', '{{.Image}}', row['ID']])
            if running != expected:
                raise ValueError('wrong image running: ' + app)


def volume_is_empty(volume, ref):
    """Look inside a volume without changing it. Anything unexpected raises."""
    result = subprocess.run(
        ['docker', 'run', '--rm', '--network', 'none', '--user', '0', '--entrypoint', 'node',
         '--mount', f'type=volume,src={volume},dst=/probe,readonly,volume-nocopy', ref,
         '-e', 'process.exit(require("node:fs").readdirSync("/probe").length ? 10 : 0)'],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if result.returncode not in (0, 10):
        raise ValueError('could not inspect volume: ' + volume)
    return result.returncode == 0


def service_containers(app, project):
    return output(['docker', 'ps', '--all', '--filter', 'label=com.docker.compose.project=' + project,
                   '--filter', 'label=com.docker.compose.service=' + app, '--format', '{{.ID}}']).splitlines()


def snapshot(cid, app, snapshot_id, dest):
    """Copy a running app's database to dest with SQLite's backup API."""
    target = f'/data/.hawk-backup-{snapshot_id}.db'
    # Open read-only: never initialize migrations in the old application.
    if app == 'hawk-learn':
        # Learn has no dependencies of its own. It uses Node's built-in SQLite.
        script = "const s=require('node:sqlite');const d=new s.DatabaseSync(process.argv[1],{readOnly:true});s.backup(d,process.argv[2]).then(()=>d.close()).catch(()=>process.exit(1));"
        arguments = []
    else:
        script = "let D;for(const m of process.argv[3].split(',')){try{D=require(m);break}catch{}}const d=new D(process.argv[1],{readonly:true,fileMustExist:true});d.backup(process.argv[2]).then(()=>d.close()).catch(()=>process.exit(1));"
        # Shop before its Astro release bundled the driver under .output.
        arguments = ['./.output/server/node_modules/better-sqlite3,better-sqlite3' if app == 'hawk-shop' else 'better-sqlite3']
    run(['docker', 'exec', cid, 'node', '-e', script, '/data/' + DATABASES[app], target, *arguments],
        stdout=subprocess.DEVNULL)
    try:
        run(['docker', 'cp', cid + ':' + target, str(dest)], stdout=subprocess.DEVNULL)
    finally:
        run(['docker', 'exec', cid, 'node', '-e', 'require("node:fs").unlinkSync(process.argv[1])', target])


def carry_over_learn_progress(compose, state, project='hawk-suite'):
    """Move student progress into Hawk Learn's volume the first time it has one.

    Learn used to keep progress.db in the container itself, so replacing the
    container erased it. This does nothing once Learn runs with its volume, and
    can be removed after that release is live. Returns whether it copied.
    """
    ids = service_containers('hawk-learn', project)
    if not ids:
        return False
    if len(ids) != 1:
        raise ValueError('ambiguous existing service: hawk-learn')
    mounts = output(['docker', 'inspect', '--format', '{{range .Mounts}}{{println .Destination}}{{end}}', ids[0]])
    if '/data' in mounts.splitlines():
        return False
    # Never replace progress the volume already holds.
    script = ('const fs=require("node:fs"),to="/data/progress.db";const data=fs.readFileSync(0);'
              'if(!fs.existsSync(to)){fs.writeFileSync(to+".new",data);fs.renameSync(to+".new",to)}')
    with tempfile.TemporaryDirectory(dir=state) as scratch:
        copy = Path(scratch) / 'progress.db'
        snapshot(ids[0], 'hawk-learn', 'carry-over', copy)
        with copy.open('rb') as file:
            # The new service definition supplies the volume, image and user.
            run(compose + ['run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', 'hawk-learn', '-e', script],
                stdin=file, stdout=subprocess.DEVNULL)
    return True


def backup(state, backup_id, key, release, project="hawk-suite"):
    """Use the currently running images to back up the pre-migration schema."""
    dest = state / 'backups'
    dest.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=state) as scratch:
        scratch = Path(scratch)
        found = []
        for app in DATABASES:
            ids = service_containers(app, project)
            if not ids:
                volume = app.replace('-', '_') + '_data'
                orphaned = output(['docker', 'volume', 'ls', '--filter', 'label=com.docker.compose.project=' + project,
                                   '--filter', 'label=com.docker.compose.volume=' + volume, '--format', '{{.Name}}'])
                # Validating Caddy above makes Compose create every app's volume,
                # so a new app has an empty one by now. Only data needs a snapshot.
                if orphaned and not all(volume_is_empty(name, image(app, release['apps'][app]))
                                        for name in orphaned.splitlines()):
                    raise ValueError('existing volume without its prior container; arrange a snapshot before deployment: ' + app)
                continue  # A fresh install has no prior state.
            if len(ids) != 1:
                raise ValueError('ambiguous existing service: ' + app)
            cid = ids[0]
            snapshot(cid, app, backup_id, scratch / (app + '.db'))
            if app == 'hawk-shop':
                run(['docker', 'cp', cid + ':/data/uploads', str(scratch / 'uploads')], stdout=subprocess.DEVNULL)
            found.append(app)
        if not found:
            return None
        # Plaintext exists only in this private temporary directory and is removed
        # on every exit. Only the encrypted archive is retained on the host.
        archive = scratch / 'state.tar.gz'
        with tarfile.open(archive, 'w:gz') as tar:
            for path in scratch.iterdir():
                if path != archive:
                    tar.add(path, arcname=path.name)
        encrypted = dest / (backup_id + '.tar.gz.enc')
        env = dict(os.environ, HAWK_BACKUP_KEY=key)
        run(['openssl', 'enc', '-aes-256-cbc', '-pbkdf2', '-salt', '-in', str(archive), '-out', str(encrypted),
             '-pass', 'env:HAWK_BACKUP_KEY'], env=env)
        tag = backup_tag(encrypted, key)
        encrypted.with_suffix(encrypted.suffix + '.hmac').write_text(tag + '\n')
        return str(encrypted)


def main(stack, target, request):
    state = stack / '.deploy'
    values = request['env']
    # Validate before staging, pulling or touching the active environment.
    env_text(values)
    for name in ('DOMAIN', 'TOKEN_ENCRYPTION_KEY', 'HAWK_BOT_TOKEN_ENCRYPTION_KEY',
                 'HAWK_BOT_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64', 'BACKUP_ENCRYPTION_KEY'):
        if not values.get(name):
            raise ValueError('missing ' + name)
    if len(values['BACKUP_ENCRYPTION_KEY']) < 32:
        raise ValueError('BACKUP_ENCRYPTION_KEY must be at least 32 characters')
    if not re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?', values['DOMAIN']):
        raise ValueError('invalid DOMAIN')
    active = json.loads((state / 'current.json').read_text()) if (state / 'current.json').exists() else None
    previous_env = Path(active['env']) if active else stack / '.env'
    old = old_token(previous_env)
    if old and old != values['TOKEN_ENCRYPTION_KEY']:
        raise ValueError('TOKEN_ENCRYPTION_KEY differs from the host')
    release = validate(json.loads((target / 'releases/production.json').read_text()))
    authenticated = 'authentication' in release
    if any(item['contract'] != 1 for item in release['apps'].values()):
        raise ValueError('bootstrap release: promote contract-v1 images for all apps first')
    if active and 'authentication' in active['release'] and not authenticated:
        raise ValueError('cannot remove authentication from an authenticated release')
    if any(name.endswith(('_IMAGE', '_TAG', '_DIR')) for name in values):
        raise ValueError('image overrides belong in the release file')
    link = logs_link(values, release)
    sha = request['suite_sha']
    release_id = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S') + '-' + sha[:12]
    config_dir = state / 'config' / release_id
    config_dir.mkdir(parents=True, mode=0o700)
    envfile = config_dir / 'stack.env'
    resolved = dict(values)
    for app in APPS:
        resolved[app.upper().replace('-', '_') + '_IMAGE'] = image(app, release['apps'][app])
    for name, item in release.get('sidecars', {}).items():
        resolved[name.upper().replace('-', '_') + '_IMAGE'] = sidecar_image(name, item)
    compose = ['docker', 'compose', '--project-name', 'hawk-suite', '--project-directory', str(target),
               '--env-file', str(envfile), '-f', str(target / 'docker-compose.yml')]
    applied = False
    saved = None
    try:
        if authenticated:
            resolved.update(prepare_auth(target, config_dir / 'auth', values, logs=link))
            resolved['HAWK_AUTH_IMAGE'] = auth_image(release)
            compose += ['-f', str(target / 'config/authentication/compose.yaml')]
            if link:
                # The private key lives only in the link's wg0.conf.
                private = resolved.pop('HAWK_LOG_WG_PRIVATE_KEY')
                resolved['HAWK_LOG_LINK_CONFIG_DIR'] = prepare_link(
                    config_dir / 'logs-link', private, values['HAWK_LOG_WG_PEER'],
                    resolved.pop('HAWK_LOG_WG_ENDPOINT'))
                resolved['HAWK_LOG_LINK_IMAGE'] = LOG_LINK_IMAGE
                compose += ['-f', str(target / 'config/authentication/logs-link.yaml')]
        envfile.write_text(env_text(resolved))
        os.chmod(envfile, 0o600)
        config = json.loads(output(compose + ['config', '--format', 'json']))
        run(compose + ['pull', '--quiet'])
        for app in APPS:
            ref = image(app, release['apps'][app])
            revision = output(['docker', 'image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', ref])
            if revision != release['apps'][app]['revision']:
                raise ValueError('source revision mismatch: ' + app)
            # docker --env-file uses literal values, unlike Compose dotenv files.
            appenv = config['services'][app]['environment']
            raw_env = config_dir / (app + '.env')
            raw_env.write_text(''.join(f'{k}={str(v).replace(chr(36) * 2, chr(36))}\n' for k, v in appenv.items()))
            os.chmod(raw_env, 0o600)
            contract = json.loads(output(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'node', ref,
                                          'scripts/deploy-check.mjs', '--contract']))
            if contract['name'] != app or contract['schema'] != 1:
                raise ValueError('invalid image contract: ' + app)
            unknown = set(appenv) - set(contract['required_env']) - set(contract['optional_env'])
            if unknown:
                raise ValueError('unrecognized app environment: ' + app + ' ' + ','.join(sorted(unknown)))
            run(['docker', 'run', '--rm', '--network', 'none', '--env-file', str(raw_env), '--entrypoint', 'node', ref,
                 'scripts/deploy-check.mjs'])
            raw_env.unlink()
        for name, item in release.get('sidecars', {}).items():
            ref = sidecar_image(name, item)
            revision = output(['docker', 'image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', ref])
            if revision != item['revision']:
                raise ValueError('source revision mismatch: ' + name)
        # Capture auth parser output: upstream diagnostics may contain credentials.
        if authenticated:
            revision = output(['docker', 'image', 'inspect', '--format', '{{index .Config.Labels "io.hawk.suite-source-revision"}}', auth_image(release)])
            if revision != release['authentication']['revision']:
                raise ValueError('authentication candidate source revision mismatch')
            result = subprocess.run(compose + ['run', '--rm', '--no-deps', 'caddy',
                'caddy', 'validate', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile'],
                capture_output=True)
            if result.returncode:
                raise ValueError('authentication gateway configuration validation failed')
        else:
            run(['docker', 'run', '--rm', '-e', 'DOMAIN=' + values['DOMAIN'], '-v', str(target / 'Caddyfile') + ':/etc/caddy/Caddyfile:ro',
                 'caddy:2-alpine', 'caddy', 'validate', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile'])
        saved = backup(state, release_id, values['BACKUP_ENCRYPTION_KEY'], release)
        carry_over_learn_progress(compose, state)
        # Applying migrations is the point after which image-only recovery may
        # be unsafe. Do not silently restore a database or restart an older image.
        applied = True
        run(compose + ['up', '-d', '--remove-orphans', '--wait', '--wait-timeout', '180'])
        reload_cmd = compose + ['exec', '-T', 'caddy', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile']
        if authenticated:
            # Upstream auth parser diagnostics may contain credentials; suppress them.
            run(reload_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            run(reload_cmd)
        check_containers(compose, release, authenticated, link)
        run([str(target / 'scripts/verify-https.sh')], env=dict(os.environ, DOMAIN=values['DOMAIN']))
        if authenticated:
            run([sys.executable, str(target / 'scripts/verify-authentication.py'), values['DOMAIN'],
                 *(['--logs'] if link else [])])
        record = dict(suite_sha=sha, release=release, env=str(envfile), directory=str(target), backup=saved, id=release_id)
        (config_dir / 'record.json').write_text(json.dumps(record, indent=2) + '\n')
        if active:
            shutil.copyfile(state / 'current.json', state / 'previous.json')
        temp = state / 'current.tmp'
        temp.write_text(json.dumps(record, indent=2) + '\n')
        os.replace(temp, state / 'current.json')
        (state / 'failed.json').unlink(missing_ok=True)
        # Secret-free receipt is forwarded to the Actions summary over SSH stdout.
        receipt = {k: v for k, v in record.items() if k not in ('env', 'directory')}
        if link:
            receipt['hawk_log_server'] = {
                'suite_public_key_base64': resolved['HAWK_AUTH_PUBLIC_KEY_BASE64'],
                'last_handshake': last_handshake(compose, values['HAWK_LOG_WG_PEER']),
            }
        print('HAWK_RECEIPT=' + json.dumps(receipt))
    except Exception:
        if applied:
            (state / 'failed.json').write_text(json.dumps(dict(suite_sha=sha, env=str(envfile), directory=str(target), id=release_id, backup=saved, previous=active)) + '\n')
            print('Release failed after apply. Previous images and encrypted backups retained; review schema compatibility before recovery.', file=sys.stderr)
        else:
            shutil.rmtree(config_dir)
            print('Release failed preflight. Active configuration was not changed.', file=sys.stderr)
        raise


if __name__ == '__main__':
    os.umask(0o077)
    try:
        request = json.load(sys.stdin)
        with registry_credentials(request.get('registry_auth')):
            main(Path(sys.argv[1]), Path(sys.argv[2]), request)
    except Exception as error:
        # Do not render subprocess args/configuration or credential parse errors.
        detail = str(error) if isinstance(error, ValueError) else type(error).__name__
        print('Deployment failed: ' + detail, file=sys.stderr)
        sys.exit(1)
