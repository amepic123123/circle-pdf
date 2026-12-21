#!/bin/bash
# Starts Circle and opens it. Keep this Termux session open while you study.
cd "$(dirname "$0")" || exit 1

if command -v termux-wake-lock >/dev/null; then
  termux-wake-lock # stops Android from putting the server to sleep
  trap termux-wake-unlock EXIT
  (sleep 2; termux-open-url http://127.0.0.1:8765) &
fi

python3 server/app.py
