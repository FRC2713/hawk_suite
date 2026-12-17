"""Check the resolved Compose config with the Hawk Scope link overlay applied."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from release import SCOPE_LINK_IMAGE

resolved = json.load(open(sys.argv[1]))
services = resolved['services']
link = services['hawk-scope-link']

# Caddy gains the scope network and keeps its own; the link shares it with nothing else.
assert set(services['caddy']['networks']) == {'shop', 'mod', 'bot', 'eye', 'learn', 'scope'}
assert set(link['networks']) == {'scope'}
assert {name for name, config in services.items() if 'scope' in config.get('networks', {})} == {'caddy', 'hawk-scope-link'}

# Only WireGuard is published; Caddy reaches 8750 over the private network.
assert [(port['target'], port['published'], port['protocol']) for port in link['ports']] == [(51820, '51820', 'udp')]
assert link['image'] == SCOPE_LINK_IMAGE
assert link['cap_add'] == ['NET_ADMIN'] and link['cap_drop'] == ['ALL']
assert link['read_only'] is True
assert 'no-new-privileges:true' in link['security_opt']
assert link['sysctls'] == {'net.ipv4.ip_forward': '1'}
assert link['tmpfs'] == ['/run']
assert 'wg show wg0 peers' in ' '.join(link['healthcheck']['test'])

# Its config, with the private key, is mounted read-only into the link alone.
assert [(volume['source'], volume['target'], volume.get('read_only')) for volume in link['volumes']] == \
    [('/tmp/scope-link', '/etc/wireguard', True)]
for name, config in services.items():
    if name != 'hawk-scope-link':
        assert not any(volume.get('source') == '/tmp/scope-link' for volume in config.get('volumes', [])), name
        assert not any('HAWK_SCOPE' in key for key in config.get('environment', {})), name
assert 'environment' not in link
print('ok   hawk-scope-link overlay')
