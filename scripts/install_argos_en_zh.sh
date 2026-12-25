#!/usr/bin/env bash
set -euo pipefail
python3 -m pip install --index-url https://pypi.org/simple argostranslate
if command -v argospm >/dev/null 2>&1; then
  argospm update
  argospm install translate-en_zh
else
  echo "argospm command was not installed. Install Argos Translate in a virtual environment and rerun." >&2
  exit 2
fi
printf '\nArgos Translate English→Chinese package installed.\n'
