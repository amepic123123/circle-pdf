#!/bin/bash
# Makes Circle start by itself whenever Termux opens. Undo with:  bash autostart.sh off
here=$(cd "$(dirname "$0")" && pwd)
rc=~/.bashrc

touch "$rc"
sed -i --follow-symlinks '/# Circle autostart$/d' "$rc"
if [ "$1" = off ]; then
  echo "Circle no longer starts by itself."
  exit
fi
[ -n "$(tail -c 1 "$rc")" ] && echo >> "$rc" # the last line had no line break
echo "[ -f '$here/start.sh' ] && ! pgrep -f server/app.py >/dev/null && bash '$here/start.sh' # Circle autostart" >> "$rc"
echo "Done. From now on, opening Termux starts Circle."
