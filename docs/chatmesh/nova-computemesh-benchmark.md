# NOVA ↔ POCO M6 5G ComputeMesh — Benchmark Evidence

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
- **Physical POCO node: NOT VERIFIED** until the owner enables MIUI Install via USB / USB debugging (Security settings) and installs the APK. Do not count phone compute capacity as available before that evidence exists.

## 6. Final stability pass status (2026-12-23, commit `2022fd9`)

- NOVA isolated companion service is installed with private Node 24.19.0 and enabled, but inactive because `/etc/chatmesh-computemesh/computemesh.token` is missing; no real NOVA↔phone link exists yet.
- Physical phone status rechecked: ADB device `6086625f` online, `in.chatmesh.computemesh` absent, `persist.security.adbinput=0`, MIUI install still `INSTALL_FAILED_USER_RESTRICTED`. Therefore none of the real phone benchmarks, transport tests (NOVA↔phone Wi-Fi, ADB-forward USB, AOA, USB local networking), resource comparisons (Cloud / Cloud+NOVA / Cloud+POCO / Cloud+NOVA+POCO), disconnect/cloud-only, or 1 h/6 h/24 h soaks could be measured. No offload benefit is claimed.
- Synthetic daemon loopback re-verified 11/11 checks including encrypted-at-rest sensitive task payloads and admission with fresh telemetry + eligible workload (34 tasks, max 2 workers), evidence `.secrets/daemon-live-test.mjs`. APK rebuilt 3,952,233 bytes sha256 `8f591e04ba96d60fce25a26fec48e1631f4e284aeb41cc1c2a2921bb50841ec4`.
- Cloud-only staging load is now clean for 2/5/10/25/50 users (1,422/1,422, 0 5xx); see `cloud-performance-recovery.md` §6. This does not change the physical-node verdict above.
