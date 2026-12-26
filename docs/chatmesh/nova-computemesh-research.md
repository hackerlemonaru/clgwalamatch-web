# NOVA ↔ POCO M6 5G ComputeMesh — Research

Date: 2026-12-23
Scope: auxiliary compute node for ChatMesh. The POCO is **not** a database authority, publisher, or canonical ACK source.

## 1. Device facts (measured over ADB, no root, no bootloader unlock)

| Item                  | Measured value                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Device                | Xiaomi POCO M6 5G (`24066PC95I`, product `breeze_p_in`, Android 15 / API 35, HyperOS `OS2.0.203.0.VNUINXM`, MIUI UI V816)  |
| SoC / ABI             | Qualcomm SM4450, arm64-v8a (+ armeabi-v7a/armeabi); CPU features include asimd, aes, pmull, sha1, sha2, crc32              |
| RAM                   | `MemTotal` 5,531,208 kB (~5.27 GiB); `MemAvailable` 2,047,252 kB at inspection time (~1.95 GiB free)                       |
| Storage               | 104 GB data partition, 71 GB used, 33 GB available (69%) — **not suitable as NOVA swap or a Postgres data directory**      |
| Battery at inspection | level 100%, AC powered, charging current 3,000,000 µA, battery temperature 310 (31.0 °C), health 2                         |
| Thermal at inspection | `Thermal Status: 0` (none), no HAL throttle                                                                                |
| ADB                   | Device authorized; `adb_enabled=1`; MIUI `persist.security.adbinput=0`, `persist.security.adbinstall=1`                    |
| Root / bootloader     | Not rooted, bootloader remains locked (`ro.boot.flash.locked=1` style policy, `ro.boot.secureboot=1`); no unlock performed |

Device evidence: `.secrets/phone-inspection.txt`.

## 2. Transport options evaluated

| Option                            | Measurement / finding                                                                                                                                                                                                                                                                                    | Verdict                                                                                                                                                      |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AOA / raw USB                     | No AOA host-mode benchmark was run; the available USB path is ADB push/pull. A 32 MiB random payload moved at 26.4 MB/s push and 26.7 MB/s pull with SHA match (`.secrets/usb-bench-random.log`). AOA would add USB-descriptor/accessory complexity and may conflict with charging or MIUI restrictions. | Not selected. Documented fallback if a future OTA/adb pairing uses USB accessory mode.                                                                       |
| Private Wi-Fi / LAN TCP           | 32 MiB phone→PC pull measured 4.0 MB/s (7,957 ms) on `wlan2`; upload samples were cache-affected (16 ms and 1.8 MB/s) and are not a reliable throughput result (`.secrets/wifi-bench.log`, `.secrets/wifi-up-bench.log`). Same-LAN only; no router port-forward and no public ADB exposure.              | **Primary transport**: persistent authenticated TCP server on phone port `47800`, initiated from NOVA daemon (`COMPUTEMESH_PHONE_HOST` private LAN address). |
| ADB `forward tcp:47800 tcp:47800` | Available once USB debugging is authorized. Zero extra network setup, but ties the node to a USB cable and the owner's computer.                                                                                                                                                                         | **Development / recovery transport only** (`COMPUTEMESH_PHONE_HOST=127.0.0.1` with `adb forward`).                                                           |
| Public ADB / mobile data          | Would expose the phone and may consume paid data; not permitted.                                                                                                                                                                                                                                         | Rejected.                                                                                                                                                    |

NOVA keeps its normal internet path and cloudflared tunnel; ComputeMesh traffic is only the phone↔NOVA socket. Both devices share the same home ISP, so this path is **not** an independent-ISP failure domain. Cloud-only operation remains the baseline when both local nodes are unavailable.

## 3. Workload selection

Kept on device (stateless or bounded, no production credentials):

- Content-free realtime hints (payload rejects `body`, `text`, `content` keys)
- Outbox batch processing helpers (no direct authoritative publish)
- Presence/typing markers
- Backup compression, checksums, AES-256-GCM encryption with ephemeral per-task keys, encrypted artifact storage helper
- Image processing/resizing
- Provider health and quota math
- Bounded stateless jobs

Explicitly excluded from the phone:

- Shell/command execution (`shell`, `cmd`, `command`, `exec`, `spawn` keys forbidden in protocol validation)
- Production database master credentials or provider-wide keys (`databaseUrl`, `masterKey`, `apiKey`, `providerKey`, `password`, `secret`, `token` forbidden)
- Canonical message ACK authority, Postgres data directory, NOVA swap/memory policy changes

## 4. Security and platform constraints researched

- Android 15 requires a foreground service type for long-lived work; the app declares `connectedDevice` and calls `startForeground` with that type, using a persistent notification while the service runs.
- The pairing token authenticates every envelope with HMAC-SHA256 and derives an AES-256-GCM transport key via `SHA-256("chatmesh-computemesh-transport-v1:" + token)`. The token is never sent over the wire; replay protection rejects duplicate nonces inside a 120 s window.
- The Android app stores the pairing token/state in Keystore-backed storage; task state is SQLite on-device; coroutines/queues have bounded sizes; telemetry reads thermal status, battery temperature, available RAM, free storage, USB/Wi-Fi state, and process/app state.
- MIUI/HyperOS adds a separate Developer Options switch **Install via USB**. With it off, `adb install` fails with `INSTALL_FAILED_USER_RESTRICTED: Install canceled by user`; MIUI input injection is also blocked (`INJECT_EVENTS`) until **USB debugging (Security settings)** is enabled. Enabling these switches requires owner action (Mi account/SIM requirements vary) and was **not** bypassed; no root or security-setting tampering was attempted.

## 5. Conclusions

1. A Kotlin Android app + Linux companion daemon sharing one versioned protocol is the lowest-complexity path that respects the no-root, no-public-ADB, no-paid-service constraints.
2. Private Wi-Fi TCP is the selected normal transport; ADB forward is a development fallback. AOA/USB remains a documented alternative only.
3. Conservative initial limits are appropriate for the 6 GB phone: 1–2 workers, 320 MiB steady memory budget (up to 400 MiB initial), 250 MiB recovery artifact storage, no CPU-force knob.
4. Physical device installation and end-to-end on-phone benchmarking are blocked on the owner enabling MIUI **Install via USB** and unlocking the device for the APK install; the daemon/protocol/scheduler were exercised against a synthetic protocol peer over loopback as documented in `nova-computemesh-benchmark.md`.

## 6. Final status note (2026-12-23, commit `2022fd9`)

B99–B106 are implemented and compiled; the isolated NOVA companion service is installed (private Node 24.19.0, enabled) and now active after owner pairing. Cloud staging load 2/5/10/25/50 is clean (1,422/1,422, 0 5xx) and multi-writer cluster backup/restore passed with 2 active writers.

## 7. Physical verification update (2026-12-23, commit `5ddf137`)

The owner installed the debug APK manually (MIUI Install via USB remained off; ADB input stayed blocked; no root/bypass) and started the foreground companion. The first live handshake exposed a real cross-language bug: Kotlin sealed payloads as 2 parts while Node expects 3 (`iv.ciphertext.tag`). Fixed in `Protocol.kt`, rebuilt APK 3,952,537 bytes sha256 `1af744…`; handshake then succeeded with 0 auth failures. Real Wi-Fi TCP tests passed: 11/11 correctness workloads, 52/52 load tasks, 30/30 screen-off tasks, registry admission healthy, cloud-only 65/65 with NOVA stopped, and a 5-minute screen-off soak (117/117 tasks, 0 task failures, 0 auth failures, same phone process, 31–32 °C, thermalStatus 0, memory ≥1,969 MiB; one automatic TCP reconnect + 4 control-API 10 s timeouts recovered). Measured resources: phone PSS ~42 MiB / RSS ~128 MiB; NOVA companion ~72 MiB current / ~79 MiB peak. Still unverified: 1 h/6 h/24 h soaks, ADB USB/AOA transports, full mode A–D resource comparisons, and offload benefit (offload stays disabled). Phone remains auxiliary only and excluded from authoritative capacity.
