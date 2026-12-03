#!/usr/bin/env bash
set -euo pipefail

REPO="Aoike123/agy-hub"
PLUGIN_NAME="agy-hub"
PLUGINS_ROOT=""
TARGET_DIR="${AGY_HUB_INSTALL_DIR:-}"

VERSION=""
DRY_RUN=0
LOCAL_MODE=0
SKIP_CLI_SETUP=0
VERIFY_CHECKSUM=0
SHOW_HELP=0

while [ "$#" -gt 0 ]; do
  arg="$1"
  shift
  case "$arg" in
    --dry-run|-n)
      DRY_RUN=1
      ;;
    --local|-l)
      LOCAL_MODE=1
      ;;
    --skip-cli-setup)
      SKIP_CLI_SETUP=1
      ;;
    --verify-checksum)
      VERIFY_CHECKSUM=1
      ;;
    --target-dir)
      if [ "$#" -eq 0 ]; then
        echo "Error: --target-dir requires a directory argument" >&2
        exit 2
      fi
      TARGET_DIR="$1"
      shift
      ;;
    --target-dir=*)
      TARGET_DIR="${arg#--target-dir=}"
      ;;
    --help|-h)
      SHOW_HELP=1
      ;;
    -*)
      echo "Error: unknown option '$arg'" >&2
      echo "Usage: $0 [--dry-run] [--local] [--target-dir <dir>] [--skip-cli-setup] [--verify-checksum] [version]" >&2
      exit 2
      ;;
    *)
      if [ -z "$VERSION" ]; then
        VERSION="$arg"
      else
        echo "Error: unexpected argument '$arg'" >&2
        exit 2
      fi
      ;;
  esac
done

if [ -z "$TARGET_DIR" ]; then
  PLUGINS_ROOT="${HOME}/.gemini/config/plugins"
  TARGET_DIR="${PLUGINS_ROOT}/${PLUGIN_NAME}"
else
  PLUGINS_ROOT="$(dirname "$TARGET_DIR")"
fi

if [ "$SHOW_HELP" -eq 1 ]; then
  cat <<EOF
Agy Hub (${PLUGIN_NAME}) Installer

Usage:
  $0 [--dry-run] [--local] [--target-dir <dir>] [--skip-cli-setup] [--verify-checksum] [version]

Options:
  --dry-run, -n         Preview planned actions and target paths without modifying files
  --local, -l           Build and install from the checked-out local repository
  --target-dir <dir>    Override target plugin installation directory
  --skip-cli-setup      Skip upstream CLI pulls (DSH & Codex CLI)
  --verify-checksum     Verify SHA256SUMS.txt in remote download mode
  --help, -h            Show this help message and exit
EOF
  exit 0
fi

NODE_BIN=""
NODE_IS_ELECTRON=0
resolve_node_runtime() {
  local candidates=()
  if [ -n "${AGY_HUB_NODE_BIN:-}" ]; then
    candidates+=("${AGY_HUB_NODE_BIN}")
  fi
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  for fixed in /usr/local/bin/node /opt/homebrew/bin/node /usr/bin/node; do
    if [ -x "$fixed" ]; then
      candidates+=("$fixed")
    fi
  done

  local cand ver major base
  for cand in "${candidates[@]}"; do
    [ -x "$cand" ] || continue
    base="$(basename "$cand" | tr '[:upper:]' '[:lower:]')"
    case "$base" in
      *antigravity*|*electron*) continue ;;
    esac
    ver="$(env -u ELECTRON_RUN_AS_NODE "$cand" -p 'process.versions.node' 2>/dev/null || true)"
    major="${ver%%.*}"
    if [ -n "$major" ] && [ "$major" -ge 20 ] 2>/dev/null; then
      NODE_BIN="$cand"
      NODE_IS_ELECTRON=0
      return 0
    fi
  done
  return 1
}

run_node() {
  env -u ELECTRON_RUN_AS_NODE "$NODE_BIN" "$@"
}

if [ -n "$VERSION" ]; then
  case "$VERSION" in
    v*) TAG="$VERSION" ;;
    *) TAG="v${VERSION}" ;;
  esac
  URL="https://github.com/${REPO}/releases/download/${TAG}/${PLUGIN_NAME}-${TAG}.zip"
  SUMS_URL="https://github.com/${REPO}/releases/download/${TAG}/SHA256SUMS.txt"
else
  URL="https://github.com/${REPO}/releases/latest/download/${PLUGIN_NAME}.zip"
  SUMS_URL="https://github.com/${REPO}/releases/latest/download/SHA256SUMS.txt"
fi

SCRIPT_DIR=""
REPO_ROOT=""
if [ -n "${BASH_SOURCE[0]:-}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
elif [ "$LOCAL_MODE" -eq 1 ]; then
  REPO_ROOT="$(pwd)"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] Agy Hub installer (standard Node.js >= 20)"
  if resolve_node_runtime; then
    echo "[dry-run] Runtime:      ${NODE_BIN}"
  fi
  if [ "$LOCAL_MODE" -eq 1 ]; then
    echo "[dry-run] Mode:         local (${REPO_ROOT})"
  else
    echo "[dry-run] Mode:         remote (${URL})"
  fi
  echo "[dry-run] Target dir:   ${TARGET_DIR}"
  if [ "$SKIP_CLI_SETUP" -eq 0 ]; then
    echo "[dry-run] Would pull upstream CLIs (atomic staging, no backup): DSH and Codex CLI"
  fi
  exit 0
fi

if ! resolve_node_runtime; then
  echo "Error: unable to locate standard Node.js >= 20. Install Node.js >= 20 or set AGY_HUB_NODE_BIN." >&2
  exit 1
fi
echo "Using runtime: ${NODE_BIN}"

if [ "$LOCAL_MODE" -eq 0 ]; then
  for cmd in curl unzip; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "Error: '$cmd' is required." >&2
      exit 1
    fi
  done
else
  if ! command -v unzip >/dev/null 2>&1; then
    echo "Error: 'unzip' is required for --local install." >&2
    exit 1
  fi
fi

TMP_DIR="$(mktemp -d)"
STAGE_DIR=""
cleanup() {
  if [ -n "$STAGE_DIR" ] && [ -e "$STAGE_DIR" ]; then
    rm -rf "$STAGE_DIR" || true
  fi
  rm -rf "$TMP_DIR" || true
}
trap cleanup EXIT

ZIP_PATH="${TMP_DIR}/${PLUGIN_NAME}.zip"
EXTRACT_DIR="${TMP_DIR}/extract"
mkdir -p "$EXTRACT_DIR" "$PLUGINS_ROOT"

if [ "$LOCAL_MODE" -eq 1 ]; then
  if [ ! -f "${REPO_ROOT}/plugin.json" ]; then
    echo "Error: --local requires running from inside an agy-hub repository" >&2
    exit 1
  fi
  RUN_NODE="${REPO_ROOT}/bin/run-node.cjs"
  echo "Building local Agy Hub release package..."
  (cd "$REPO_ROOT" && run_node "$RUN_NODE" --build)
  (cd "$REPO_ROOT" && run_node "$RUN_NODE" "${REPO_ROOT}/scripts/dist/build-release.mjs" --out-dir "$TMP_DIR")
else
  echo "Downloading Agy Hub (${URL})..."
  curl -fsSL "$URL" -o "$ZIP_PATH"

  if [ "$VERIFY_CHECKSUM" -eq 1 ]; then
    SUMS_PATH="${TMP_DIR}/SHA256SUMS.txt"
    curl -fsSL "$SUMS_URL" -o "$SUMS_PATH"
    ZIP_NAME="$(basename "$URL")"
    EXPECTED_HASH="$(awk -v name="$ZIP_NAME" '$2 == name { print $1; exit }' "$SUMS_PATH")"
    if [ -z "$EXPECTED_HASH" ]; then
      echo "Error: checksum for ${ZIP_NAME} not found in SHA256SUMS.txt" >&2
      exit 1
    fi
    if command -v sha256sum >/dev/null 2>&1; then
      ACTUAL_HASH="$(sha256sum "$ZIP_PATH" | awk '{print $1}')"
    elif command -v shasum >/dev/null 2>&1; then
      ACTUAL_HASH="$(shasum -a 256 "$ZIP_PATH" | awk '{print $1}')"
    else
      echo "Error: sha256sum or shasum is required for --verify-checksum" >&2
      exit 1
    fi
    if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
      echo "Error: SHA256 mismatch for ${ZIP_NAME} (expected ${EXPECTED_HASH}, got ${ACTUAL_HASH})" >&2
      exit 1
    fi
  fi
fi

echo "Extracting package..."
unzip -q "$ZIP_PATH" -d "$EXTRACT_DIR"

SRC_DIR="${EXTRACT_DIR}/${PLUGIN_NAME}"
for sentinel in plugin.json dist/mcp/server.mjs dist/cli.mjs sidecars/agy-hub/dist/main.mjs; do
  if [ ! -f "${SRC_DIR}/${sentinel}" ]; then
    echo "Error: invalid package (missing ${PLUGIN_NAME}/${sentinel})" >&2
    exit 1
  fi
done
if [ -d "${SRC_DIR}/agents" ] && find "${SRC_DIR}/agents" -type f -name "*.md" | grep -q .; then
  echo "Error: refusing install — package contains unsupported custom plugin agents/*.md." >&2
  exit 1
fi

PREV_HOOK_ENABLED=0
if [ -f "${TARGET_DIR}/hooks.json" ]; then
  if run_node -e '
    const fs = require("node:fs");
    const h = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.exit(h["agy-hub-path-guard"]?.enabled === true ? 0 : 1);
  ' "${TARGET_DIR}/hooks.json" 2>/dev/null; then
    PREV_HOOK_ENABLED=1
  fi
fi

STAGE_DIR="$(mktemp -d "${PLUGINS_ROOT}/.agy-hub-stage.XXXXXX")"
rm -rf "$STAGE_DIR"
cp -R "$SRC_DIR" "$STAGE_DIR"

BACKUP_DIR="${TARGET_DIR}.bak.$$"
HAD_OLD=0
if [ -L "$TARGET_DIR" ]; then
  rm -f "$TARGET_DIR"
elif [ -e "$TARGET_DIR" ]; then
  mv "$TARGET_DIR" "$BACKUP_DIR"
  HAD_OLD=1
fi

if mv "$STAGE_DIR" "$TARGET_DIR"; then
  STAGE_DIR=""
  if [ "$HAD_OLD" -eq 1 ]; then
    rm -rf "$BACKUP_DIR"
  fi
else
  if [ "$HAD_OLD" -eq 1 ] && [ ! -e "$TARGET_DIR" ] && [ -e "$BACKUP_DIR" ]; then
    mv "$BACKUP_DIR" "$TARGET_DIR" || true
  fi
  exit 1
fi

if [ "$PREV_HOOK_ENABLED" -eq 1 ]; then
  run_node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [targetDir, prevHook] = process.argv.slice(1);
    try {
      const hooksPath = path.join(targetDir, "hooks.json");
      const hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
      if (prevHook === "1" && hooks["agy-hub-path-guard"]) {
        hooks["agy-hub-path-guard"].enabled = true;
      }
      fs.writeFileSync(hooksPath, JSON.stringify(hooks, null, 2) + "\n", "utf8");
    } catch {}
  ' "$TARGET_DIR" "$PREV_HOOK_ENABLED" || true
fi

chmod +x "${TARGET_DIR}/scripts/install.sh" || true

if [ "$SKIP_CLI_SETUP" -eq 0 ]; then
  echo "Pulling upstream CLI engines (DSH + Codex CLI, atomic staging, no backup)..."
  run_node "${TARGET_DIR}/bin/run-node.cjs" "${TARGET_DIR}/dist/cli.mjs" runtime install dsh || echo "Warning: DSH pull skipped/failed"
  run_node "${TARGET_DIR}/bin/run-node.cjs" "${TARGET_DIR}/dist/cli.mjs" runtime install codex || echo "Warning: Codex CLI pull skipped/failed"
fi

echo ""
echo "Agy Hub installed to: ${TARGET_DIR}"
echo "Restart Antigravity and enable 'Agy Hub' in Customizations -> Installed."
