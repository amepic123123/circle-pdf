#!/bin/bash
# Starts Circle, which then opens itself in the browser. Keep this Termux session open while you study.
cd "$(dirname "$0")" || exit 1

if command -v termux-wake-lock >/dev/null; then
  termux-wake-lock # stops Android from putting the server to sleep
  trap termux-wake-unlock EXIT
fi

python3 server/app.py "$@"
# Another Circle is already running and still needs the wake lock, so leave it on.
[ $? -eq 75 ] && trap - EXIT
