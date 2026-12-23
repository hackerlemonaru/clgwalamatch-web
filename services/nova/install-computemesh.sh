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
NODE_BIN="${NODE_BIN:-/usr/bin/node}"
if [[ ! -x "$NODE_BIN" ]]; then
  echo "computemesh install: Node.js runtime not found at $NODE_BIN" >&2
  exit 1
fi

# Node.js compatibility: daemon requires node:sqlite (DatabaseSync), available
# in Node.js >= 22.5 (or 22.5+/23+). Fail early instead of crash-looping.
if ! "$NODE_BIN" -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(":memory:"); db.exec("create table t(x)"); db.prepare("insert into t values (?)").run(1); db.close();' >/dev/null 2>&1; then
  echo "computemesh install: $NODE_BIN lacks node:sqlite DatabaseSync support; install Node.js >= 22.5 (recommended 24 LTS) and re-run" >&2
  exit 1
fi
NODE_VERSION="$("$NODE_BIN" -p 'process.versions.node')"
echo "computemesh install: Node.js $NODE_VERSION supports node:sqlite"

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
install -d -o chatmesh -g chatmesh -m 0750 /run/chatmesh

install -d -o root -g chatmesh -m 0750 /etc/chatmesh
if [[ ! -f /etc/chatmesh/computemesh.env ]]; then
  install -o root -g chatmesh -m 0640 "$REPO_ROOT/services/nova/computemesh.env.example" /etc/chatmesh/computemesh.env
  echo "computemesh install: created /etc/chatmesh/computemesh.env (review phone host and limits)"
else
  chown root:chatmesh /etc/chatmesh/computemesh.env
  chmod 0640 /etc/chatmesh/computemesh.env
fi

if [[ -f /etc/chatmesh/computemesh.token ]]; then
  chown chatmesh:chatmesh /etc/chatmesh/computemesh.token
  chmod 0600 /etc/chatmesh/computemesh.token
  TOKEN_READY=1
else
  TOKEN_READY=0
  echo "computemesh install: /etc/chatmesh/computemesh.token is missing" >&2
  echo "computemesh install: open the app, copy Show pairing token, then:" >&2
  echo "  install -o chatmesh -g chatmesh -m 0600 /dev/stdin /etc/chatmesh/computemesh.token" >&2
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
