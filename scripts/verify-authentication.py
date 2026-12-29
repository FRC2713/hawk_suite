#!/usr/bin/env python3
"""Read-only public denial checks. Never sends credentials or follows redirects."""
import http.client
import json
import sys
from urllib.parse import urlsplit


def verify(domain, logs=False):
    targets = [(app, '/') for app in ('shop', 'mod', 'bot', 'scout', 'learn', 'cad')]
    if logs:
        targets.extend([('logs', '/'), ('logs', '/tokens')])
    for app, path in targets:
        for headers in ({}, {'Cookie': 'AUTHP_ACCESS_TOKEN=invalid',
                             'X-Hawk-Identity': 'admin'}):
            connection = http.client.HTTPSConnection(f'{app}.{domain}', timeout=15)
            try:
                connection.request('GET', path, headers=headers)
                response = connection.getresponse()
                location = urlsplit(response.getheader('Location', ''))
                if response.status not in (302, 303, 307, 401, 403):
                    raise ValueError(f'{app}: anonymous or forged access was not denied')
                if response.status < 400 and (location.scheme != 'https' or
                        location.netloc != f'apps.{domain}' or not location.path.startswith('/auth')):
                    raise ValueError(f'{app}: unexpected authentication redirect')
                response.read()
            finally:
                connection.close()
        print(f'  ok   {app}: anonymous and forged access denied')


def verify_mcp(domain, apps=('scout', 'cad', 'shop', 'bot')):
    """An MCP client must reach each app, be refused, and be told where to sign in."""
    for app in apps:
        origin = f'https://{app}.{domain}'
        connection = http.client.HTTPSConnection(f'{app}.{domain}', timeout=15)
        try:
            connection.request('POST', '/mcp', body='{}', headers={'Content-Type': 'application/json'})
            response = connection.getresponse()
            response.read()
            challenge = response.getheader('WWW-Authenticate', '')
            if response.status != 401 or f'{origin}/.well-known/oauth-protected-resource/mcp' not in challenge:
                raise ValueError(f'{app}: MCP clients cannot start sign-in ({response.status})')
            connection.request('GET', '/.well-known/oauth-protected-resource/mcp')
            response = connection.getresponse()
            body = response.read()
            if response.status != 200 or json.loads(body).get('resource') != f'{origin}/mcp':
                raise ValueError(f'{app}: MCP sign-in details are missing or wrong')
        finally:
            connection.close()
        print(f'  ok   {app}: MCP clients can start sign-in')


def verify_public_mcp(domain):
    """Learn's lessons need no sign-in, so an MCP client must get straight in."""
    connection = http.client.HTTPSConnection(f'learn.{domain}', timeout=15)
    try:
        connection.request('POST', '/mcp', body=json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'}),
                           headers={'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream'})
        response = connection.getresponse()
        body = response.read()
        if response.status != 200 or not json.loads(body).get('result', {}).get('tools'):
            raise ValueError(f'learn: MCP clients cannot read lessons ({response.status})')
    finally:
        connection.close()
    print('  ok   learn: MCP clients can read lessons')


if __name__ == '__main__':
    verify(sys.argv[1], logs='--logs' in sys.argv[2:])
    verify_mcp(sys.argv[1])
    verify_public_mcp(sys.argv[1])
