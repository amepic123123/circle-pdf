#!/bin/bash
# Run this if answers do not arrive. It shows which step is stuck.
cd "$(dirname "$0")" && python3 tools/check.py
