"""Check the resolved Compose config with the Hawk Log Server link overlay applied."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from release import LOG_LINK_IMAGE

resolved = json.load(open(sys.argv[1]))
services = resolved['services']
link = services['hawk-log-server-link']

# Caddy gains the logs network and keeps its own; the link shares it with nothing else.
assert set(services['caddy']['networks']) == {'shop', 'mod', 'bot', 'eye', 'learn', 'cad', 'logs'}
assert set(link['networks']) == {'logs'}
assert {name for name, config in services.items() if 'logs' in config.get('networks', {})} == {'caddy', 'hawk-log-server-link'}

# Only WireGuard is published; Caddy reaches 8750 and 9494 over the private network.
assert [(port['target'], port['published'], port['protocol']) for port in link['ports']] == [(51820, '51820', 'udp')]
assert link['image'] == LOG_LINK_IMAGE
assert link['cap_add'] == ['NET_ADMIN'] and link['cap_drop'] == ['ALL']
assert link['read_only'] is True
assert 'no-new-privileges:true' in link['security_opt']
assert link['sysctls'] == {'net.ipv4.ip_forward': '1'}
assert link['tmpfs'] == ['/run']
assert 'wg show wg0 peers' in ' '.join(link['healthcheck']['test'])

# Its config, with the private key, is mounted read-only into the link alone.
assert [(volume['source'], volume['target'], volume.get('read_only')) for volume in link['volumes']] == \
    [('/tmp/logs-link', '/etc/wireguard', True)]
for name, config in services.items():
    if name != 'hawk-log-server-link':
        assert not any(volume.get('source') == '/tmp/logs-link' for volume in config.get('volumes', [])), name
        assert not any('HAWK_LOG' in key for key in config.get('environment', {})), name
assert 'environment' not in link
print('ok   hawk-log-server-link overlay')
