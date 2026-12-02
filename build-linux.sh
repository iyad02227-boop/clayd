#!/usr/bin/env bash
# Build a portable Linux x64 bundle: standalone clayd binary + Node engine.
# Run on Linux (or WSL):  ./build-linux.sh
set -euo pipefail

cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"

VERSION="${VERSION:-1.0.0}"
NAME="clayd-linux-x64-${VERSION}"
BUILD_ROOT="${CLAYD_BUILD_DIR:-$PWD/build-linux}"
STAGE="$BUILD_ROOT/$NAME"

command -v python3 >/dev/null 2>&1 || { echo "python3 is required"; exit 1; }
if [ ! -d node_modules/ws ]; then
  echo "node_modules/ws is missing. Run: npm install --omit=dev"
  exit 1
fi

rm -rf "$STAGE"
mkdir -p "$STAGE/client" "$STAGE/shared" "$STAGE/node_modules"
cp clayd.py test.py README-LINUX.md install.sh "$STAGE/"
cp client/index.js "$STAGE/client/index.js"
cp shared/protocol.js "$STAGE/shared/protocol.js"
cp -R node_modules/ws "$STAGE/node_modules/ws"
chmod +x "$STAGE/install.sh"

echo "[1/3] compiling standalone binary"
if python3 -m venv "$BUILD_ROOT/venv" >/dev/null 2>&1 \
   && "$BUILD_ROOT/venv/bin/python" -m pip install --quiet --upgrade pip pyinstaller >/dev/null 2>&1 \
   && "$BUILD_ROOT/venv/bin/pyinstaller" --onefile --clean --noconfirm \
        --name clayd --distpath "$BUILD_ROOT/bin" --workpath "$BUILD_ROOT/work" \
        --specpath "$BUILD_ROOT" clayd.py >/dev/null 2>&1; then
  install -m 0755 "$BUILD_ROOT/bin/clayd" "$STAGE/clayd"
  echo "      standalone binary ready"
else
  echo "      PyInstaller unavailable; writing python launcher fallback"
  cat > "$STAGE/clayd" <<'LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
exec python3 "$DIR/clayd.py" "$@"
LAUNCHER
  chmod +x "$STAGE/clayd"
fi

echo "[2/3] packing tarball"
mkdir -p dist
tar -C "$BUILD_ROOT" -czf "dist/$NAME.tar.gz" "$NAME"

echo "[3/3] checksum"
( cd dist && sha256sum "$NAME.tar.gz" | tee "$NAME.tar.gz.sha256" )

# Publish the artifact through the hosted site (/download).
if [ -d vercel ]; then
  mkdir -p vercel/downloads
  cp "dist/$NAME.tar.gz" "dist/$NAME.tar.gz.sha256" vercel/downloads/
  echo "      copied to vercel/downloads/"
fi

echo
echo "Artifact: dist/$NAME.tar.gz"
echo "Size:     $(du -h "dist/$NAME.tar.gz" | cut -f1)"
