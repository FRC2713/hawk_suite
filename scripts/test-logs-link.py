#!/usr/bin/env python3
"""Test the pinned hawk-log-server-link image, configured as deploy.py configures it,
against a stand-in Hawk Log Server at the other end of a real WireGuard tunnel:
TCP 8750 and 9494 are forwarded, other ports aren't, and the server can't reach anything on
the suite's network through the link."""
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from auth_config import prepare_link
from release import LOG_LINK_IMAGE as IMAGE

SERVER = 'python:3.13-alpine'
run_id = uuid.uuid4().hex[:8]
network, link, home, sibling = (f'logs-link-{name}-{run_id}' for name in ('net', 'link', 'home', 'sibling'))


def docker(*args, check=True, input=None):
    return subprocess.run(['docker', *args], check=check, capture_output=True, text=True, input=input)


def keys():
    private = docker('run', '--rm', '--entrypoint', 'wg', IMAGE, 'genkey').stdout.strip()
    public = docker('run', '--rm', '-i', '--entrypoint', 'wg', IMAGE, 'pubkey', input=private + '\n').stdout.strip()
    return private, public


def fetch(url, timeout=3):
    """Body from a throwaway client on the suite's network, or None."""
    result = docker('run', '--rm', '--network', network, '--entrypoint', 'wget', IMAGE,
                    '-q', '-O-', '-T', str(timeout), url, check=False)
    return result.stdout.strip() if result.returncode == 0 else None


def health():
    return docker('inspect', '--format', '{{.State.Health.Status}}', link).stdout.strip()


def until(check, seconds, what):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(1)
    raise SystemExit(f'FAIL {what}')


def main():
    docker('pull', '--quiet', IMAGE)
    docker('pull', '--quiet', SERVER)
    link_private, link_public = keys()
    home_private, home_public = keys()
    temp = tempfile.TemporaryDirectory()
    config = prepare_link(Path(temp.name) / 'logs-link', link_private, home_public, 'offline.invalid:51820')
    docker('network', 'create', network)
    try:
        docker('run', '-d', '--name', sibling, '--network', network, SERVER,
               'python', '-m', 'http.server', '8080')
        sibling_ip = docker('inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
                            sibling).stdout.strip()
        script = '''set -eu
ip link add wg0 type wireguard
printf '%s\\n' "$KEY" | wg set wg0 private-key /dev/stdin listen-port 51820 peer "$PEER" \
    allowed-ips 10.88.0.1/32,"$SIBLING"/32
ip address add 10.88.0.2/32 dev wg0
ip link set wg0 up
ip route add 10.88.0.1/32 dev wg0
# Try to reach the suite's network through the tunnel; the link must refuse.
ip route add "$SIBLING"/32 dev wg0
exec sleep 2147483647'''
        docker('run', '-d', '--name', home, '--network', network, '--network-alias', 'home',
               '--cap-add', 'NET_ADMIN', '-e', 'KEY=' + home_private,
               '-e', 'PEER=' + link_public, '-e', 'SIBLING=' + sibling_ip,
               '--entrypoint', 'sh', IMAGE, '-c', script)
        # Exactly what config/authentication/logs-link.yaml applies.
        docker('run', '-d', '--name', link, '--network', network, '--network-alias', 'link',
               '--cap-drop', 'ALL', '--cap-add', 'NET_ADMIN', '--read-only', '--tmpfs', '/run',
               '--security-opt', 'no-new-privileges:true', '--sysctl', 'net.ipv4.ip_forward=1',
               '-v', config + ':/etc/wireguard:ro',
               '--health-cmd', 'sh /etc/wireguard/check-link.sh', '--health-interval', '30s',
               '--health-timeout', '5s', '--health-start-period', '10s', '--health-start-interval', '2s',
               IMAGE)
        for port in ('8750', '9494', '9000'):
            docker('run', '-d', '--name', f'{home}-{port}', '--network', 'container:' + home, SERVER,
                   'sh', '-c', f'mkdir /www && echo port-{port} > /www/health && exec python -m http.server {port} -d /www')

        until(lambda: health() == 'healthy', 60, 'link reports healthy')
        assert docker('exec', link, 'wg', 'show', 'wg0', 'latest-handshakes').stdout.split()[1] == '0'
        print('  ok   DNS outage does not block local link health')
        # Restore DNS and run the next scheduled check without waiting 30 seconds.
        (Path(config) / 'endpoint').write_text('home:51820\n')
        docker('exec', link, 'sh', '/etc/wireguard/check-link.sh')
        until(lambda: int(docker('exec', home, 'wg', 'show', 'wg0', 'latest-handshakes').stdout.split()[1]) > 0,
              60, 'link initiates a handshake before any request')
        assert docker('exec', link, 'wg', 'show', 'wg0', 'persistent-keepalive').stdout.split()[1] == '25'
        print('  ok   link initiates the tunnel to the passive home listener')
        for port in (8750, 9494):
            message = f'TCP {port} reaches the matching server port over WireGuard'
            until(lambda: fetch(f'http://link:{port}/health') == f'port-{port}', 60, message)
            print('  ok   ' + message)
        assert fetch('http://link:9000/health') is None, 'other ports must not be forwarded'
        print('  ok   other ports are not forwarded')
        assert fetch(f'http://{sibling_ip}:8080/') is not None, 'sibling must answer on the suite network'
        reached = docker('exec', home, 'wget', '-q', '-O-', '-T', '3', f'http://{sibling_ip}:8080/', check=False)
        assert reached.returncode != 0, 'the server must not reach the suite network through the link'
        print('  ok   the server cannot reach the suite network through the link')
        docker('stop', '--time', '10', link)
        assert docker('inspect', '--format', '{{.State.Running}}', link).stdout.strip() == 'false'
        print('  ok   link stops')
    except BaseException:
        for name in (link, home):
            logs = docker('logs', name, check=False)
            print(f'--- {name} logs', file=sys.stderr)
            print(logs.stdout + logs.stderr, file=sys.stderr)
        raise
    finally:
        for name in (f'{home}-8750', f'{home}-9494', f'{home}-9000', home, link, sibling):
            docker('rm', '-f', '-v', name, check=False)
        docker('network', 'rm', network, check=False)
        temp.cleanup()


if __name__ == '__main__':
    main()
