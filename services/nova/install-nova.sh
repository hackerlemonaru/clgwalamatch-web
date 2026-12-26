#!/usr/bin/env bash
# Idempotent ChatMesh NOVA installer. Run as root from the extracted deploy
# bundle. Does not modify SSH, passwords, authorized keys, Cloudflare Tunnel
# configuration, NOVA slices, or the existing memory controller.
set -Eeuo pipefail
umask 027

STAGE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ "$(id -u)" -eq 0 ] || { echo "install-nova.sh must run as root" >&2; exit 1; }
[ -f "$STAGE/chatmesh.env" ] || { echo "missing staged chatmesh.env" >&2; exit 1; }
[ -d "$STAGE/api" ] || { echo "missing staged api build" >&2; exit 1; }

if ! id -u chatmesh >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/chatmesh --shell /usr/sbin/nologin --user-group chatmesh
fi

install -d -m 0755 /opt/chatmesh /opt/chatmesh/bin /opt/chatmesh/api
install -d -m 0700 /etc/chatmesh
install -d -m 0750 -o chatmesh -g chatmesh /var/lib/chatmesh /var/lib/chatmesh/pgdata /var/lib/chatmesh/run /var/lib/chatmesh/backups

# Runtime binaries (root-owned, read-only to the service user).
install -m 0755 "$STAGE"/bin/laptop-gateway.mjs /opt/chatmesh/bin/laptop-gateway.mjs
install -m 0755 "$STAGE"/bin/nova-node-agent.mjs /opt/chatmesh/bin/nova-node-agent.mjs
install -m 0755 "$STAGE"/bin/chatmesh-backup.mjs /opt/chatmesh/bin/chatmesh-backup.mjs
install -m 0755 "$STAGE"/bin/chatmesh-quota.mjs /opt/chatmesh/bin/chatmesh-quota.mjs
install -m 0755 "$STAGE"/bin/chatmesh-outbox-worker.mjs /opt/chatmesh/bin/chatmesh-outbox-worker.mjs
if [ -f "$STAGE/bin/chatmesh-aux-controller.mjs" ]; then
  install -m 0755 "$STAGE"/bin/chatmesh-aux-controller.mjs /opt/chatmesh/bin/chatmesh-aux-controller.mjs
fi
install -m 0755 "$STAGE"/bin/hardware-probe.sh /opt/chatmesh/bin/hardware-probe.sh

# Prebuilt Next.js standalone app. Wipe the old app tree, keep the cache dir.
if [ -d /opt/chatmesh/api ]; then
  find /opt/chatmesh/api -mindepth 1 -maxdepth 1 ! -name '.next' -exec rm -rf {} +
  rm -rf /opt/chatmesh/api/.next
fi
cp -a "$STAGE/api/." /opt/chatmesh/api/
chown -R root:root /opt/chatmesh/api
find /opt/chatmesh/api -type d -exec chmod 0755 {} +
find /opt/chatmesh/api -type f -exec chmod 0644 {} +
install -d -m 0750 -o chatmesh -g chatmesh /opt/chatmesh/api/.next/cache

# Secrets: root-only environment file read by systemd before dropping privileges.
install -m 0600 -o root -g root "$STAGE/chatmesh.env" /etc/chatmesh/chatmesh.env

# PostgreSQL cluster: initialize only if absent; never overwrite existing data.
if [ ! -f /var/lib/chatmesh/pgdata/PG_VERSION ]; then
  if [ -n "$(ls -A /var/lib/chatmesh/pgdata 2>/dev/null || true)" ]; then
    echo "pgdata exists but is not a PostgreSQL cluster; refusing to overwrite" >&2
    exit 1
  fi
  chown chatmesh:chatmesh /var/lib/chatmesh/pgdata
  runuser -u chatmesh -- /usr/lib/postgresql/17/bin/initdb \
    -D /var/lib/chatmesh/pgdata --auth=trust --encoding=UTF8 --locale=C.UTF-8 >/dev/null
fi
install -m 0600 -o chatmesh -g chatmesh "$STAGE/postgresql.conf" /var/lib/chatmesh/pgdata/postgresql.conf
install -m 0600 -o chatmesh -g chatmesh "$STAGE/pg_hba.conf" /var/lib/chatmesh/pgdata/pg_hba.conf
chown -R chatmesh:chatmesh /var/lib/chatmesh/pgdata /var/lib/chatmesh/run /var/lib/chatmesh/backups

# Unit files (existing NOVA units are untouched).
install -m 0644 "$STAGE"/systemd/chatmesh-*.service /etc/systemd/system/
install -m 0644 "$STAGE"/systemd/chatmesh-*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable chatmesh-pg.service >/dev/null
systemctl restart chatmesh-pg.service

for _ in $(seq 1 30); do
  if /usr/lib/postgresql/17/bin/pg_isready -h 127.0.0.1 -p 55432 -q; then break; fi
  sleep 1
done
/usr/lib/postgresql/17/bin/pg_isready -h 127.0.0.1 -p 55432 -q || {
  echo "PostgreSQL did not become ready" >&2
  systemctl status chatmesh-pg.service --no-pager -l >&2 || true
  exit 1
}

systemctl enable chatmesh-hardware-probe.timer >/dev/null
systemctl start chatmesh-hardware-probe.timer || true
systemctl start chatmesh-hardware-probe.service || true
systemctl enable chatmesh-gateway.service chatmesh-api.service chatmesh-agent.service chatmesh-outbox-worker.service >/dev/null
for unit in chatmesh-gateway.service chatmesh-api.service chatmesh-agent.service chatmesh-outbox-worker.service; do
  systemctl restart "$unit"
done
systemctl enable --now chatmesh-backup-checkpoint.timer chatmesh-backup-daily.timer chatmesh-quota.timer >/dev/null 2>&1 || true
systemctl restart chatmesh-backup-checkpoint.timer chatmesh-backup-daily.timer chatmesh-quota.timer

sleep 2
for unit in chatmesh-pg.service chatmesh-gateway.service chatmesh-api.service chatmesh-agent.service chatmesh-outbox-worker.service; do
  printf '%-34s %s\n' "$unit" "$(systemctl is-active "$unit" || true)"
done
echo "ChatMesh NOVA install complete"
