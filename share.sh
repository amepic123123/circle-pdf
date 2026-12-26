#!/bin/bash
# Runs Circle on this computer and opens it to your other devices through Cloudflare. Ctrl+C stops both.
#   bash share.sh                      a random link that changes every time (no account needed)
#   CIRCLE_URL=https://... bash share.sh   your own domain, with its Cloudflare tunnel already running
cd "$(dirname "$0")" || exit 1

if [ -z "$CIRCLE_URL" ]; then
  command -v cloudflared >/dev/null || { echo "Install cloudflared first."; exit 1; }
  log=$(mktemp)
  cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8765 >"$log" 2>&1 &
  tunnel=$!
  trap 'kill $tunnel 2>/dev/null; rm -f "$log"' EXIT
  for _ in {1..60}; do
    CIRCLE_URL=$(grep -oE 'https://[a-z0-9]+(-[a-z0-9]+)+\.trycloudflare\.com' "$log" | head -1)
    [ -n "$CIRCLE_URL" ] && break
    kill -0 $tunnel 2>/dev/null || break
    sleep 0.5
  done
  [ -n "$CIRCLE_URL" ] || { cat "$log"; echo "Cloudflare did not give a link. Try again."; exit 1; }
fi

export CIRCLE_URL
bash start.sh "$@"
