#!/usr/bin/env bash
# Root-only hardware probe for the ChatMesh NOVA agent. Writes a small,
# sanitized JSON file (no serial numbers, model names or paths) for the agent.
set -Eeuo pipefail
OUT="${NOVA_HARDWARE_PATH:-/run/chatmesh/hardware.json}"
mkdir -p "$(dirname "$OUT")"
SMARTCTL="$(command -v smartctl || true)"
[ -n "$SMARTCTL" ] || SMARTCTL=/usr/sbin/smartctl
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
if [ -x "$SMARTCTL" ] && "$SMARTCTL" -H -A /dev/sda >"$TMP" 2>/dev/null; then
  HEALTH="$(grep -Eio 'SMART overall-health self-assessment test result: *(PASSED|FAILED)' "$TMP" | grep -Eio 'PASSED|FAILED' | head -1 || true)"
  [ -n "$HEALTH" ] || HEALTH=unknown
  attr() {
    # attribute name column is the last field after the numeric ID and flags.
    grep -E "^ *$1 " "$TMP" | awk '{print $10}' | head -1 || true
  }
  REALLOC="$(attr 5)"; PENDING="$(attr 197)"; UNCORRECT="$(attr 198)"; CRC="$(attr 199)"
  TEMP="$(grep -E '^ *(194|190) ' "$TMP" | awk '{print $10}' | head -1 || true)"
  num_or_null() { case "${1:-}" in ''|*[!0-9]*) echo null;; *) echo "$1";; esac; }
  printf '{"smartHealth":"%s","temperatureC":%s,"reallocatedSectors":%s,"pendingSectors":%s,"uncorrectableSectors":%s,"crcErrors":%s,"capturedAt":"%s"}\n' \
    "$HEALTH" "$(num_or_null "$TEMP")" "$(num_or_null "$REALLOC")" "$(num_or_null "$PENDING")" "$(num_or_null "$UNCORRECT")" "$(num_or_null "$CRC")" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$TMP.json"
else
  printf '{"smartHealth":"unknown","temperatureC":null,"reallocatedSectors":null,"pendingSectors":null,"uncorrectableSectors":null,"crcErrors":null,"capturedAt":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$TMP.json"
fi
install -m 0644 "$TMP.json" "$OUT"
rm -f "$TMP.json"
