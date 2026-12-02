#!/usr/bin/env bash
# Install the unpacked clayd bundle into ~/.local/bin (or the directory given).
set -euo pipefail
SELF="$(readlink -f "${BASH_SOURCE[0]}")"
DIR="$(cd "$(dirname "$SELF")" && pwd)"
DEST="${1:-$HOME/.local/bin}"

mkdir -p "$DEST"
ln -sf "$DIR/clayd" "$DEST/clayd"
chmod +x "$DIR/clayd" 2>/dev/null || true

echo "Installed clayd -> $DEST/clayd"
case ":$PATH:" in
  *":$DEST:"*) ;;
  *) echo "Add $DEST to PATH to run 'clayd' from anywhere." ;;
esac
echo "Next: clayd setup"
