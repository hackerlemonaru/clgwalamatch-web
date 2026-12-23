#!/usr/bin/env bash
# Install ONLY the ChatMesh ComputeMesh companion daemon on NOVA.
# It does not modify existing ChatMesh services, PostgreSQL, cloudflared,
# SSH configuration, memory policies, swap or ZRAM.
#
# Usage (as root):
#   bash services/nova/install-computemesh.sh
#
# The pairing token is never generated or printed here. Create
# /etc/chatmesh/computemesh.token from the Android app's "Show pairing token".
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "computemesh install: run as root" >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE_VERSION_REQUIRED="${COMPUTEMESH_NODE_VERSION:-24.19.0}"
RUNTIME_DIR=/opt/chatmesh/computemesh/runtime
RUNTIME_NODE="$RUNTIME_DIR/bin/node"
NODE_BIN="${NODE_BIN:-$RUNTIME_NODE}"

sqlite_supported() {
  local candidate="$1"
  [[ -x "$candidate" ]] || return 1
  "$candidate" -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(":memory:"); db.exec("create table t(x)"); db.prepare("insert into t values (?)").run(1); db.close();' >/dev/null 2>&1
}

if [[ "$NODE_BIN" == "$RUNTIME_NODE" ]] && ! sqlite_supported "$NODE_BIN"; then
  # NOVA's system Node may be older than node:sqlite. Provision a private
  # runtime only for this companion service; do not modify system Node or
  # existing ChatMesh services.
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) NODE_ARCH=x64 ;;
    aarch64|arm64) NODE_ARCH=arm64 ;;
    *) echo "computemesh install: unsupported architecture $ARCH" >&2; exit 1 ;;
  esac
  TARBALL="node-v${NODE_VERSION_REQUIRED}-linux-${NODE_ARCH}.tar.gz"
  TMP_DIR="$(mktemp -d /var/tmp/cwm-node.XXXXXX)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  echo "computemesh install: provisioning private Node.js $NODE_VERSION_REQUIRED runtime in $RUNTIME_DIR"
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION_REQUIRED}/SHASUMS256.txt" -o "$TMP_DIR/SHASUMS256.txt"
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION_REQUIRED}/${TARBALL}" -o "$TMP_DIR/${TARBALL}"
  (cd "$TMP_DIR" && grep " ${TARBALL}$" SHASUMS256.txt | sha256sum -c -)
  tar -xzf "$TMP_DIR/${TARBALL}" -C "$TMP_DIR"
  install -d -o root -g chatmesh -m 0750 "$RUNTIME_DIR/bin"
  install -o root -g chatmesh -m 0755 "$TMP_DIR/node-v${NODE_VERSION_REQUIRED}-linux-${NODE_ARCH}/bin/node" "$RUNTIME_NODE"
  install -o root -g chatmesh -m 0640 "$TMP_DIR/node-v${NODE_VERSION_REQUIRED}-linux-${NODE_ARCH}/LICENSE" "$RUNTIME_DIR/LICENSE" 2>/dev/null || true
  rm -rf "$TMP_DIR"
  trap - EXIT
fi

if ! sqlite_supported "$NODE_BIN"; then
  echo "computemesh install: $NODE_BIN lacks node:sqlite DatabaseSync support; set COMPUTEMESH_NODE_VERSION or NODE_BIN to Node.js >= 22.5 (recommended 24 LTS) and re-run" >&2
  exit 1
fi
NODE_VERSION="$("$NODE_BIN" -p 'process.versions.node')"
echo "computemesh install: Node.js $NODE_VERSION at $NODE_BIN supports node:sqlite"

if ! getent group chatmesh >/dev/null; then
  echo "computemesh install: group chatmesh missing (expected existing ChatMesh install)" >&2
  exit 1
fi
if ! id -u chatmesh >/dev/null 2>&1; then
  useradd --system --gid chatmesh --home-dir /var/lib/chatmesh --no-create-home --shell /usr/sbin/nologin chatmesh
fi

# Installation layout: /opt/chatmesh/computemesh contains the daemon, core,
# protocol and admission modules. Relative imports stay inside this directory.
install -d -o root -g chatmesh -m 0750 /opt/chatmesh/computemesh
install -o root -g chatmesh -m 0640 \
  "$REPO_ROOT/services/nova/chatmesh-computemesh.mjs" \
  "$REPO_ROOT/services/nova/computemesh-core.mjs" \
  /opt/chatmesh/computemesh/
# Install real shared modules here (not the repo re-export stubs) so no
# relative path escapes /opt/chatmesh/computemesh.
install -o root -g chatmesh -m 0640 \
  "$REPO_ROOT/lib/chatmesh/computemesh/protocol.mjs" \
  "$REPO_ROOT/lib/chatmesh/computemesh/admission.mjs" \
  /opt/chatmesh/computemesh/

install -d -o chatmesh -g chatmesh -m 0750 /var/lib/chatmesh/computemesh
# Dedicated runtime and config directories: never alter existing
# /etc/chatmesh (0700 root), /run/chatmesh or their services.
install -d -o chatmesh -g chatmesh -m 0750 /run/chatmesh-computemesh
install -d -o root -g chatmesh -m 0750 /etc/chatmesh-computemesh
if [[ ! -f /etc/chatmesh-computemesh/computemesh.env ]]; then
  install -o root -g chatmesh -m 0640 "$REPO_ROOT/services/nova/computemesh.env.example" /etc/chatmesh-computemesh/computemesh.env
  echo "computemesh install: created /etc/chatmesh-computemesh/computemesh.env (review phone host and limits)"
else
  chown root:chatmesh /etc/chatmesh-computemesh/computemesh.env
  chmod 0640 /etc/chatmesh-computemesh/computemesh.env
fi

if [[ -f /etc/chatmesh-computemesh/computemesh.token ]]; then
  chown chatmesh:chatmesh /etc/chatmesh-computemesh/computemesh.token
  chmod 0600 /etc/chatmesh-computemesh/computemesh.token
  TOKEN_READY=1
else
  TOKEN_READY=0
  echo "computemesh install: /etc/chatmesh-computemesh/computemesh.token is missing" >&2
  echo "computemesh install: open the app, copy Show pairing token, then:" >&2
  echo "  install -o chatmesh -g chatmesh -m 0600 /dev/stdin /etc/chatmesh-computemesh/computemesh.token" >&2
fi

# Ensure existing pool/systemd state is not stranded; touch only this service.
install -o root -g root -m 0644 "$REPO_ROOT/services/nova/chatmesh-computemesh.service" /etc/systemd/system/chatmesh-computemesh.service
systemctl daemon-reload
systemctl enable chatmesh-computemesh.service

if [[ "$TOKEN_READY" -eq 1 ]]; then
  systemctl restart chatmesh-computemesh.service
  sleep 1
  systemctl is-active chatmesh-computemesh.service || true
  echo "computemesh install: status file /run/chatmesh/computemesh.json"
else
  echo "computemesh install: installed and enabled, NOT started until token file exists" >&2
  exit 2
fi
