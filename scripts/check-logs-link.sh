#!/bin/sh
# Keep local health independent of home DNS and reachability. A fresh
# handshake means WireGuard already knows the right address.
set -efu
status=$(wg show wg0 latest-handshakes)
set -- $status
[ "$#" -eq 2 ] || exit 1
if [ "$2" -eq 0 ] || [ "$(( $(date +%s) - $2 ))" -gt 180 ]; then
    endpoint=$(cat /etc/wireguard/endpoint)
    # Resolve after wg-quick starts, so a DNS outage cannot block Suite.
    if WG_ENDPOINT_RESOLUTION_RETRIES=0 timeout 3 wg set wg0 peer "$1" endpoint "$endpoint"; then
        # Re-arm keepalive to send immediately, even after giving up retries.
        wg set wg0 peer "$1" persistent-keepalive 0
        wg set wg0 peer "$1" persistent-keepalive 25
    else
        echo 'Could not refresh the log server endpoint. Retrying on the next check.' >&2
    fi
fi
