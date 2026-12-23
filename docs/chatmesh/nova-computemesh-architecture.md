# NOVA ↔ POCO M6 5G ComputeMesh — Architecture

Date: 2026-12-23
Status: source implemented, APK built, registry entry created on cloud staging; physical phone install pending owner action (see benchmark/failure-matrix docs).

## 1. Components

```
Android 15 POCO (Kotlin app, package in.chatmesh.computemesh.debug)
  MainActivity ── starts/stops ── ComputeMeshService (connectedDevice FGS)
      ├─ TransportServer (persistent TCP :47800, newline JSON envelopes)
      ├─ Protocol.kt (mirror of shared v1 canonical JSON + AES-256-GCM + HMAC-SHA256)
      ├─ AuthStore.kt (Android Keystore protected pairing token/state)
      ├─ TaskStore.kt (SQLite task state, idempotency, leases)
      ├─ WorkloadExecutor.kt (bounded workloads; no shell, no credentials)
      └─ Telemetry.kt (battery temp, thermal status, RAM, storage, USB/Wi-Fi, app state)

NOVA Linux companion (services/nova/chatmesh-computemesh.mjs, systemd unit)
  ├─ outbound TCP client → phone:47800 (reconnect backoff 500 ms → 10 s)
  ├─ computemesh-core.mjs (ComputeMeshScheduler + SQLite TaskStore via node:sqlite)
  ├─ loopback-only control API 127.0.0.1:47810 (/health, /status, /tasks, /control)
  ├─ status snapshot file (COMPUTEMESH_STATUS_PATH)
  └─ unit: services/nova/chatmesh-computemesh.service + computemesh.env.example
```

Shared protocol: `lib/chatmesh/computemesh/protocol.mjs` (+ `protocol.d.mts` types). The Kotlin mirror lives in `computemesh/android/app/src/main/java/in/chatmesh/computemesh/Protocol.kt`. `package `in`.chatmesh.computemesh` is backtick-escaped because `in` is a Kotlin keyword.

## 2. Wire protocol (v1)

- Framing: single-line JSON envelope, max 6 MiB per envelope.
- Envelope fields: `v, type, id, ts, nodeId, nonce, enc, hmac`.
- Payload: canonical JSON (sorted keys, deterministic number/string quoting) encrypted with AES-256-GCM; output `ivBase64.ciphertextBase64.tagBase64`.
- Key derivation: `transportKey = SHA-256("chatmesh-computemesh-transport-v1:" + pairingToken)`; min token length 16.
- Authentication: `HMAC-SHA256(transportKey, "v\ntype\nid\nts\nnodeId\nnonce\nenc")`; constant-time comparison.
- Replay protection: `ReplayWindow` (120 s tolerance, 4096 nonces) rejects repeated nonces; timestamps must be within tolerance.
- Message types: `hello, hello_ack, heartbeat, task_offer, task_accept, task_result, task_error, task_cancel, task_progress, drain, pause, resume, ack, ping, pong, error`.
- Workload allowlist + size caps per workload; forbidden keys rejected anywhere in payload (`shell, cmd, command, exec, spawn, credentials, credential, databaseUrl, database_url, masterKey, privateKey, apiKey, providerKey, password, secret, token`); hints must be content-free. See `protocol.test.ts` (3/3 pass).

## 3. Scheduler and safety model (`services/nova/computemesh-core.mjs`)

- Persistent SQLite queue: tasks carry status (`queued/offered/executing/completed/failed/cancelled`), attempts, max attempts (1–10, default 3), deadline, available-at, lease, fencing token, idempotency key.
- Dispatch: bounded by `maxWorkers` (default 2; 1–4 clamp), memory budget, recovery storage budget, telemetry throttles, pause/drain flags, and heartbeats.
- Capability/throttle checks: phone must be connected and have fresh heartbeat; thermal (`battery_thermal_hard` at ≥44 °C, warn/throttle above 39 °C), memory (`memory_hard` below 200 MiB available, throttle), storage (`storage_hard` below 150 MiB free), app state, and worker reduction when throttled.
- Leases: offer carries `leaseUntil` and unique `fencingToken`; expiry or disconnect requeues with exponential backoff; stale fencing tokens/duplicate results are ignored; cancel marks task cancelled and suppresses stale results; restart recovery resets in-flight tasks.
- Credential revocation: bad HMAC or wrong `nodeId` fails closed, increments auth failure counters, closes the transport, and reconnects with a longer delay.
- Safety invariants: phone executes auxiliary tasks only. It never publishes canonical messages, never returns canonical ACKs, never stores production database or provider-wide keys, and is never used as NOVA swap or Postgres storage. Cloud-only (Vercel + managed Postgres/Neon + providers) does not depend on NOVA or POCO.

## 4. Android app details

- `minSdk 29`, `targetSdk/compileSdk 35`, AGP 8.7.3, Kotlin 2.0.21, coroutines 1.9.0 (`computemesh/android/` standalone Gradle project).
- Foreground service `connectedDevice` with notification; starts/stops from `MainActivity`; pairing token generated/shown in app and stored via Keystore.
- Transport server listens on phone `0.0.0.0:47800` for the authenticated TCP path used by NOVA over private Wi-Fi/ADB forward; no public ADB exposure; stop/pause/drain/status controls and stats exposed in-app and via daemon control API.
- Telemetry covers battery temperature/level/charging, thermal status, available memory, free storage, USB/Wi-Fi connectivity, app/process state.
- Bounded recovery cache; no unbounded queues; executors use bounded coroutines/workers.

## 5. Registry integration

Added `"compute"` to `NodeRole` in `lib/chatmesh/registry.ts`. Registration script: `scripts/chatmesh/register-computemesh-node.ts` (staging/loopback only; idempotent). It registers and verifies:

- kind `computemesh`, name `poco-m6-5g-01`, roles `["compute"]`, `ownerApproved: true`, quotaScope `local-free`, region `local-network`, no public endpoint.
- capabilities: `auxiliary: true`, `authoritative: false`, `transport: "nova-proxy"`, `maxWorkers: 2`, `memoryBudgetMiB: 320`, `recoveryStorageMiB: 250`, workload list, `canPublishCanonicalAck: false`, `shellAccess: false`, `productionKeysOnDevice: false`.
- Cloud staging registration result (`2026-12-23T06:35:31.060Z`): id `e528c624-3199-4898-89e4-65da00e4db2a`, state `healthy` (new → verifying → healthy), `.secrets/register-computemesh-node.json`. A second run returned `unchanged`.

## 6. Setup commands

### On NOVA (not executed in this session; host changes are owner-performed)

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin chatmesh-computemesh  # if absent
sudo install -d -o chatmesh-computemesh -g chatmesh-computemesh /var/lib/chatmesh/computemesh /run/chatmesh
sudo install -m 600 computemesh.env.example /etc/chatmesh/computemesh.env
# Put the token shown by the Android app into /etc/chatmesh/computemesh.token (mode 600)
# Set COMPUTEMESH_PHONE_HOST to the phone's private LAN IP (or 127.0.0.1 with adb forward for development)
sudo cp services/nova/chatmesh-computemesh.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now chatmesh-computemesh
curl http://127.0.0.1:47810/health
```

Environment template: `services/nova/computemesh.env.example` (`COMPUTEMESH_TOKEN_FILE`, `PHONE_NODE_ID=poco-m6-5g-01`, `MAX_WORKERS=2`, `MEMORY_BUDGET_MIB=320`, `RECOVERY_STORAGE_MIB=250`, lease 15 s, tick 500 ms).

### On the POCO (owner-assisted)

1. Enable Developer Options → **Install via USB** and **USB debugging (Security settings)** (MIUI may require Mi account/SIM; do not root or unlock bootloader).
2. `adb install -r -g computemesh/android/app/build/outputs/apk/debug/app-debug.apk` (package `in.chatmesh.computemesh.debug`).
3. Open the app, tap Start, and use **Show pairing token** to copy the token into `/etc/chatmesh/computemesh.token` on NOVA (never commit it).
4. Primary transport: ensure phone and NOVA are on the same private Wi-Fi/LAN and set `COMPUTEMESH_PHONE_HOST` to the phone IP. Development: `adb forward tcp:47800 tcp:47800` and use `127.0.0.1`.

### Registry (already run on cloud staging control)

```bash
DATABASE_URL=<cloud-staging-control> CHAT_CLOUD_STAGING_DATABASE_URL=<cloud-staging-control> \
  pnpm tsx scripts/chatmesh/register-computemesh-node.ts
```

## 7. Resource configuration and limits

| Resource         | Initial                              | Notes                                                                                        |
| ---------------- | ------------------------------------ | -------------------------------------------------------------------------------------------- |
| Android workers  | 1–2                                  | daemon cap 1–4, default 2                                                                    |
| Memory budget    | 320 MiB steady (400 MiB initial cap) | scheduler throttles/reduces workers when phone available memory is low; never forces max CPU |
| Recovery storage | 250 MiB                              | bounded artifacts; no swap/Postgres dir use                                                  |
| Transport        | TCP 47800; loopback control 47810    | persistent, authenticated, auto-reconnect                                                    |
| Auth             | per-device pairing token (≥16 chars) | Keystore on phone; token file mode 600 on NOVA                                               |
| Task state       | SQLite on both sides                 | durable queue/status; pruning bounded                                                        |

## 8. Known gaps and honest limits

- Physical APK install/service start on the POCO is blocked by MIUI `INSTALL_FAILED_USER_RESTRICTED` (Install via USB off) and ADB input is blocked (`persist.security.adbinput=0`); no root/security bypass was used. Therefore on-device execution, real phone telemetry during tasks, and real phone↔NOVA benchmarks remain unverified.
- NOVA host was not modified or restarted; daemon deployment and systemd service setup are owner steps.
- Shared ISP means NOVA+POCO is not an independent network failure domain.
- The auxiliary node has no canonical ACK authority by design; it cannot substitute for cloud/canonical database availability.

## 9. B99–B106 implementation and deployment status (2026-12-23, commit `2022fd9`)

- **B99 admission:** Core daemon status exposes `phoneDevice`, `lastVerifiedWorkload` and `admission`; admission requires fresh authenticated device telemetry plus an eligible successful workload; stale/unverified nodes are quarantined by `scripts/chatmesh/register-computemesh-node.ts`. Registry run against cloud staging moved `poco-m6-5g-01` healthy→quarantined (`status_file_missing`). Evidence `.secrets/computemesh-registry-quarantine.json`.
- **B100 workload/offload:** authenticated loopback daemon client `/tasks` + `/tasks/:id`; optional offload remains disabled by default (`COMPUTEMESH_OFFLOAD=1` to enable); backup checksum/compression and encrypted recovery store integrated in `scripts/chatmesh/backup.ts`; JPG resize integrated in the legacy upload route. No measured offload speedup/benefit yet; do not present hint validation as publication.
- **B101 NOVA companion install:** deployed only the new companion service to NOVA with private Node 24.19.0 runtime `/opt/chatmesh/computemesh/runtime/bin/node` (system Node stays v20.19.2), isolated dirs `/etc/chatmesh-computemesh`, `/run/chatmesh-computemesh`, `/var/lib/chatmesh/computemesh`, `/opt/chatmesh/computemesh`; token file mode 0600 owner `chatmesh:chatmesh`; systemd `chatmesh-computemesh.service` enabled but **inactive** because the token file is missing. Existing services and system Node were left unchanged.
- **B102–B104:** daemon TaskStore encrypts sensitive payloads/results at rest with token-derived AES-256-GCM (redacts when no secret); Android TaskStore strips sensitive keys and bounds count/bytes/age; redacted completed results re-execute instead of replaying; recovery artifact hash verified before reuse; quota is `unknown` (never zero) for missing/invalid/non-finite/stale samples with thresholds warn .60/preferOther .70/decline .75/drain .80/stop .90; image bounds checked before decode with sampling, max pixels/bytes, OOM handling and guaranteed recycle.
- **B105/B106:** `conv-1f` stale target checkpoint repaired via verified baseline A2→A3B at writer epoch 8; replication/failover tests pass 7/7 isolated; deterministic env cleanup/lease clocks covered by existing test harness. Full Vitest on final code: 50 files / 253 tests passed, exit 0 (`.secrets/vitest-full-final.log`); `tsc --noEmit` exit 0.
- **Physical verification remains blocked:** Android debug APK rebuilt (3,952,233 bytes, sha256 `8f591e04ba96d60fce25a26fec48e1631f4e284aeb41cc1c2a2921bb50841ec4`); device `6086625f` online, package absent, `persist.security.adbinput=0`, MIUI install fails `INSTALL_FAILED_USER_RESTRICTED`. No on-device Keystore/pairing/foreground-service/screen-off/task/thermal/Wi-Fi/USB tests or soaks were run. Owner must enable MIUI Install via USB or install the APK manually, then obtain the pairing token.
