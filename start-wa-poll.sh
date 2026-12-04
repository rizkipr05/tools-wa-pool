#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
PORT="${PORT:-3000}"
RUNTIME_DIR="$(pwd)/.runtime"
PORTABLE_NODE_DIR="$RUNTIME_DIR/node"

echo "========================================================="
echo "  WA Poll to Excel - Auto Setup & Launcher (Linux/macOS)"
echo "========================================================="
echo ""

# 1. Cek Node.js >= 22
NODE_BIN=""
if [[ -x "$PORTABLE_NODE_DIR/bin/node" ]]; then
  export PATH="$PORTABLE_NODE_DIR/bin:$PATH"
  NODE_BIN="$PORTABLE_NODE_DIR/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
fi

NODE_OK=0
if [[ -n "$NODE_BIN" ]]; then
  NODE_VER="$("$NODE_BIN" -v 2>/dev/null || echo "")"
  NODE_MAJOR="${NODE_VER#v}"
  NODE_MAJOR="${NODE_MAJOR%%.*}"
  if [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] && (( NODE_MAJOR >= 22 )); then
    NODE_OK=1
    echo "[1/4] Node.js terdeteksi: $NODE_VER (OK)"
  else
    echo "[1/4] Node.js terdeteksi ($NODE_VER), tetapi butuh minimal v22."
  fi
else
  echo "[1/4] Node.js belum terpasang."
fi

if (( NODE_OK == 0 )); then
  echo "[1/4] Mengunduh Node.js v22 LTS portable..."
  mkdir -p "$RUNTIME_DIR"
  OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
  ARCH_RAW="$(uname -m)"
  case "$ARCH_RAW" in
    x86_64|amd64) ARCH="x64" ;;
    arm64|aarch64) ARCH="arm64" ;;
    *) echo "[ERROR] Arsitektur tidak didukung: $ARCH_RAW"; exit 1 ;;
  esac
  BASE_URL="https://nodejs.org/dist/latest-v22.x/"
  TAR_NAME="$(curl -fsSL "${BASE_URL}SHASUMS256.txt" | grep -oE "node-v22\.[0-9]+\.[0-9]+-${OS}-${ARCH}\.tar\.xz" | head -n 1 || true)"
  if [[ -z "$TAR_NAME" ]]; then
    BASE_URL="https://nodejs.org/dist/v22.14.0/"
    TAR_NAME="node-v22.14.0-${OS}-${ARCH}.tar.xz"
  fi
  echo "      Mengunduh ${BASE_URL}${TAR_NAME} ..."
  curl -fL "${BASE_URL}${TAR_NAME}" -o "$RUNTIME_DIR/node.tar.xz"
  rm -rf "$RUNTIME_DIR/node_extract" "$PORTABLE_NODE_DIR"
  mkdir -p "$RUNTIME_DIR/node_extract"
  tar -xJf "$RUNTIME_DIR/node.tar.xz" -C "$RUNTIME_DIR/node_extract"
  mv "$RUNTIME_DIR/node_extract"/node-v22* "$PORTABLE_NODE_DIR"
  rm -rf "$RUNTIME_DIR/node_extract" "$RUNTIME_DIR/node.tar.xz"
  export PATH="$PORTABLE_NODE_DIR/bin:$PATH"
  NODE_BIN="$PORTABLE_NODE_DIR/bin/node"
  echo "[1/4] Node.js terpasang: $("$NODE_BIN" -v)"
fi

# 2. Cek & Install Dependensi
if [[ ! -d "node_modules/@whiskeysockets/baileys" || ! -d "node_modules/express" || ! -d "node_modules/exceljs" ]]; then
  echo "[2/4] Memasang dependensi aplikasi (npm install)..."
  npm install --no-audit --no-fund
else
  echo "[2/4] Dependensi aplikasi sudah lengkap (OK)."
fi

# 3. Buka browser otomatis setelah server siap
echo "[3/4] Menyiapkan auto-open browser di http://localhost:${PORT} ..."
(
  for _ in $(seq 1 40); do
    sleep 0.5
    if curl -fsS --noproxy '*' "http://127.0.0.1:${PORT}/api/status" >/dev/null 2>&1; then
      if command -v xdg-open >/dev/null 2>&1; then
        xdg-open "http://localhost:${PORT}" >/dev/null 2>&1 || true
      elif command -v open >/dev/null 2>&1; then
        open "http://localhost:${PORT}" >/dev/null 2>&1 || true
      fi
      break
    fi
  done
) &

# 4. Jalankan server
echo "[4/4] Menjalankan server WA Poll to Excel..."
echo "      Tekan Ctrl+C untuk menghentikan server."
echo ""
exec env PORT="$PORT" "$NODE_BIN" --no-warnings src/server.js
