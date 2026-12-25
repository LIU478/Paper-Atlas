#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -x "node_modules/.bin/electron" ]; then
  echo "请先运行 npm install" >&2
  exit 1
fi
npm start
