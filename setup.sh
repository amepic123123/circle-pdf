#!/bin/bash
# One-time setup. Safe to run again.
set -e
cd "$(dirname "$0")"

if command -v pkg >/dev/null; then # Termux
  echo "Installing Python (this can take a few minutes)..."
  pkg update -y -o Dpkg::Options::=--force-confold
  pkg install -y python python-cryptography
fi

python3 -c "import cryptography" 2>/dev/null || { echo "Python's cryptography package is missing. In Termux run: pkg install python-cryptography"; exit 1; }
python3 tools/fetch_vendor.py
if command -v pkg >/dev/null; then bash autostart.sh; fi

echo
echo "Setup finished. Start Circle with:  bash $PWD/start.sh"
