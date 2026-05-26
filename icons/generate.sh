#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC="$SCRIPT_DIR/icon.svg"

for size in 16 32 48 128; do
  rsvg-convert -w "$size" -h "$size" "$SRC" -o "$SCRIPT_DIR/icon${size}.png"
  echo "icon${size}.png"
done
