# NOVA ↔ POCO M6 5G ComputeMesh — Benchmark Evidence

> **2026-12-23 Phase 5 update:** sections 1–5 below describe the earlier pre-install scope. Physical POCO
> verification, stage timings, Mode B–D comparisons, bandwidth and soak results are in
> `docs/chatmesh/phase5-report.md`. Measured Mode C throughput (0.83–1.43 tasks/s) is far below local Node
> (2,234.85 tasks/s); offload remains disabled and physical 1-hour soak results are summarized there.

Date: 2026-12-23
**Honest scope:** the Android APK builds and the daemon/protocol/scheduler were exercised end-to-end against a synthetic protocol peer over loopback. The physical POCO APK could **not** be installed because MIUI's **Install via USB** switch is off (`INSTALL_FAILED_USER_RESTRICTED: Install canceled by user`); ADB input injection is also blocked (`persist.security.adbinput=0`). No root/bootloader/security bypass was used. Therefore on-phone execution latency, phone CPU/RAM during tasks, and real NOVA↔POCO TCP numbers are **not verified**.

## 1. Build and source verification

| Check                   | Result                                                                                                                                                                   | Evidence                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Android APK debug build | PASS, 3.7 MB, package `in.chatmesh.computemesh.debug`, minSdk 29, target/compileSdk 35, AGP 8.7.3, Kotlin 2.0.21                                                         | `computemesh/android/app/build/outputs/apk/debug/app-debug.apk`; `.secrets/apk-build-online.log` |
| Kotlin source bounds    | Compile-time manifest/gradle configuration (foreground service type `connectedDevice`, permissions, no exported service); APK built with backtick-escaped Kotlin package | `computemesh/android/`                                                                           |
| Protocol tests          | 3/3 PASS (encryption/HMAC, replay, forbidden keys/size/content-free hints)                                                                                               | `lib/chatmesh/computemesh/protocol.test.ts`, `.secrets/focused-tests.log`                        |
| Scheduler/failure tests | 4/4 PASS (offer/accept/result/idempotency, crash/lease/stale fencing/retry, throttle/pause/drain, disconnect/revocation/restart recovery)                                | `lib/chatmesh/computemesh/scheduler.test.mjs`                                                    |
| Registry                | PASS: POCO registered as auxiliary compute node id `e528c624-3199-4898-89e4-65da00e4db2a`, state healthy, roles `["compute"]`                                            | `.secrets/register-computemesh-node.json`                                                        |

## 2. Device transport measurements (from inspection/benchmarks)

| Path                                 | Value                                                                                  | Interpretation                                                                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADB USB push/pull (32 MiB random)    | 26.4 MB/s push, 26.7 MB/s pull, SHA match                                              | Fastest measured USB path; used only as a documented alternative, not as AOA                                                                      |
| Wi-Fi `wlan2` phone→PC pull (32 MiB) | 4.0 MB/s (7,957 ms)                                                                    | Selected primary transport is private Wi-Fi TCP for persistent pairing; throughput is modest but adequate for hints/checksums/compression batches |
| Wi-Fi upload                         | Samples 16 ms (cache) and 1.8 MB/s                                                     | Not a trustworthy throughput figure; needs re-measurement on the installed phone path                                                             |
| Device inspection                    | 5.27 GiB RAM / 1.95 GiB available; 33 GB free storage; 31 °C battery; thermal status 0 | Safe headroom at idle; not a task-load measurement                                                                                                |

Evidence: `.secrets/phone-inspection.txt`, `.secrets/usb-bench-random.log`, `.secrets/wifi-bench.log`, `.secrets/wifi-up-bench.log`.

## 3. Live daemon + synthetic protocol peer benchmark (loopback)

The real `services/nova/chatmesh-computemesh.mjs` daemon was started with its real SQLite state store and loopback control API; a temporary synthetic TCP peer implemented the phone side of the same protocol (hello/hello_ack, ping/pong, task_offer/accept/result, cancel, wrong-token rejection). This validates the daemon and protocol integration, **not** the Kotlin app.

| Test                                                        | Result                                                                                                   |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Handshake, authenticated encrypted TCP                      | PASS                                                                                                     |
| All 10 workload types end-to-end through daemon control API | PASS (results checked; checksum/encrypt/compress/quota/hint/outbox/presence/provider-health/image/store) |
| Idempotent duplicate enqueue                                | PASS (`duplicate: true`)                                                                                 |
| Cancel queued/executing task                                | PASS                                                                                                     |
| Max concurrent workers observed                             | 2 (cap honored)                                                                                          |
| Pause → queued blocked → resume completed                   | PASS                                                                                                     |
| Drain → queued blocked → undrain completed                  | PASS                                                                                                     |
| Transport disconnect + reconnect + post-reconnect task      | PASS (peer saw 3 connects; daemon reconnect backoff working)                                             |
| Wrong pairing token (`heartbeat` with bad HMAC)             | PASS rejected + transport closed + reconnect (daemon authFailures=1)                                     |
| 33 tasks executed across tests                              | PASS                                                                                                     |

Measured wall-clock per task through the control API (includes up to ~25 ms polling interval and loopback encryption):

| Workload                  | ms  |
| ------------------------- | --- |
| realtime-hint             | 93  |
| backup-checksum (256 KiB) | 186 |
| backup-compress           | 140 |
| backup-encrypt (64 KiB)   | 79  |
| backup-store (16 KiB)     | 138 |
| image-process (8 KiB)     | 94  |
| outbox-batch (3 events)   | 108 |
| presence-typing           | 111 |
| provider-health           | 109 |
| quota-math                | 98  |

Batch of 20 checksum tasks with synthetic 20 ms execution each, 2 workers: **1,067 ms** total wall clock (includes serial enqueue calls and completion polling). Evidence: `.secrets/computemesh-live-benchmark.json`, `.secrets/computemesh-live-daemon.log`; script `.secrets/daemon-live-test.mjs`.

## 4. What could not be measured / done

- Physical POCO install and service start (MIUI Install via USB off; requires owner tap and possibly Mi account/SIM). No APK UI screenshot, no on-device keystore/token generation, no real device thermal/CPU/RAM during workload, no real phone↔NOVA LAN timing.
- Actual AOA USB mode (only ADB push/pull was measured).
- 100/200/500 local synthetic cloud load stages were not run in this session; cloud staging stages are recorded in `cloud-performance-recovery.md` and stopped on safety thresholds.
- 1 h / 6 h / 24 h soaks were not run (lower stages did not all pass; physical node unavailable).

## 5. Verdict

- **ComputeMesh auxiliary node (source + protocol + scheduler + registry): READY FOR OWNER-ASSISTED DEVICE BRING-UP.** Build, protocol validation, scheduler tests, live daemon integration, and registry registration pass.
- **Physical POCO node: VERIFIED on Wi-Fi TCP (2026-12-23, commit `5ddf137`)** for on-device workloads, screen-off execution and a 5-minute screen-off soak; 1 h/6 h/24 h soaks, ADB USB/AOA transport, full mode A–D comparisons and offload benefit remain unmeasured. Do not treat the phone as authoritative capacity; it is auxiliary only.

## 6. Physical verification measurements (2026-12-23, commit `5ddf137`)

- **Link:** owner installed the debug APK manually; first handshake exposed a Kotlin sealed-payload 2-part vs Node 3-part format bug (306 phone auth failures). Fixed in `Protocol.kt`; rebuilt APK 3,952,537 bytes sha256 `1af744858118f2ce6119ae42352bb8aa1f983081d3da0768003ef5953ffe8754`; real handshake then connected with `authFailures: 0`, foreground `connectedDevice` service active, Android 15/model `24066PC95I`, target `10.134.195.25:47800`.
- **Workload correctness:** 11/11 checked tasks passed: checksum SHA-256 + byte count, gzip compress 127,200→449 bytes, AES-256-GCM encrypt, recovery store + integrity-verified reuse, image processing (64×64, 1,351 bytes output), outbox dedupe (9 accepted, 1 deduped), provider health healthy, quota thresholds allow/warn + unknown stays unknown, content-free realtime hint, presence typing. Evidence `.secrets/physical-workloads.out`.
- **Load benchmark (Wi-Fi TCP):** 52/52 tasks completed, 0 failed, 0 auth failures: 24 small quota-math p50 976 ms / p95 1,180 ms / 1.56 tasks/s; 16×256 KiB checksum p50 2,151 / p95 3,187 ms / 0.55 tasks/s; 12×256 KiB gzip p50 2,258 / p95 3,274 ms / 0.53 tasks/s. Evidence `.secrets/physical-bench.out`.
- **Screen-off / foreground:** 30/30 tasks completed while `screenOn:false`, `appState:active`, foreground service active, 0 auth failures; p50 1,196 ms / p95 2,796 ms (`.secrets/screen-off-result.json`).
- **5-minute screen-off soak:** 117/117 tasks completed, 0 task failures, 0 auth failures; phone process/PID alive with `startedAt` unchanged; battery 31–32 °C, thermalStatus 0, available memory 1,969–2,121 MiB, queue depth 0, recovery cache 48 KiB unchanged; one automatic TCP reconnect (`transportConnects:2`, `transportDisconnects:1`) with 4 control-API 10 s timeouts during the disruption, then recovery without operator action (`.secrets/soak-5m.json`).
- **Disconnect/cloud-only:** NOVA companion stopped; staging root 200 and cloud stage-2 load 65/65 (0 5xx/429/other, p95 445 ms); NOVA restart auto-reconnected to the phone (`.secrets/cloud-load-cloudonly-stage2.json`). Registry admission: `poco-m6-5g-01` healthy with fresh telemetry + verified workloads (`.secrets/computemesh-registry-admitted.json`).
- **Resources measured:** phone app PSS ~42 MiB / RSS ~128 MiB; NOVA companion current ~72 MiB / peak ~79 MiB, systemd 96 MiB high / 160 MiB max / 30% CPU quota. Full Cloud / Cloud+NOVA / Cloud+POCO / Cloud+NOVA+POCO comparison matrix was not run.
- **Not measured:** 1 h/6 h/24 h soaks; ADB-forward USB and AOA transports (phone USB attaches to the Windows host, not the remote NOVA host); offload benefit (offload disabled by default). No offload speedup is claimed.
- Earlier synthetic loopback 11/11 checks and cloud staging load 2/5/10/25/50 (1,422/1,422, 0 5xx) remain recorded in `cloud-performance-recovery.md` §6.
