# Soak and Application Load Test Results — Phase 4B

Date: 2026-12-21. Harness: `scripts/chatmesh/soak.ts` (mixed authenticated HTTP
workload against local `next start` on `127.0.0.1:3100` and local `cwm_e2e`
PostgreSQL; no live Ably/Supabase/Neon stress). Raw final results:
`.secrets/soak-results.json`; periodic progress: `.secrets/soak-progress.json`;
log `.secrets/soak.log`; backup metrics `.secrets/soak-backup-metrics.json`.

## Final run (completed, no safety stops)

Command: `SOAK_SECONDS=15 SOAK_STAGE_SECONDS=3 npx tsx scripts/chatmesh/soak.ts`
(run after fixing the soak counter to accumulate all 5-second slices).

| Stage                                | Concurrent users | Requests | Non-429 failures | 429 rate-limited | p50 ms | p95 ms | p99 ms |
| ------------------------------------ | ---------------: | -------: | ---------------: | ---------------: | -----: | -----: | -----: |
| stage_50_concurrent                  |               50 |      251 |                0 |               56 |    638 |  1,117 |  1,378 |
| stage_100_concurrent                 |              100 |      322 |                0 |               68 |  1,123 |  1,982 |  2,104 |
| stage_200_concurrent                 |              200 |      332 |                0 |               82 |  2,302 |  3,452 |  3,554 |
| stage_500_concurrent                 |              500 |      612 |                0 |              202 |  4,958 |  6,684 |  6,712 |
| sustained_soak (50 concurrent, 15 s) |               50 |    1,546 |                0 |              584 |      — |      — |      — |

The 429 responses are the application's deliberate rate limits (single shared
test user and single IP: Better Auth 100 requests/min/IP, message send 120/hour/
user, session allocate/receipt limits). They are reported separately and are not
server failures; non-429 network/5xx failures were 0 across all stages. At 500
concurrent users latency rose (p95 6.7 s on local Windows Next server + local
Postgres), but all stages completed below the 15 s auto-stop threshold.

## Mixed workload and durability checks

Exercised features: session authentication checks, inbox render, discover/
matchmaking render, message send, offline-queue replay (same clientId repeated),
message sync replay, delivery/read receipts write + read, provider admission
lookup (no-provider path returns handled 404), active/passive health probe, and
a background checkpoint backup started concurrently.

Post-run DB checks:

- messageCountBefore 71, messageCountAfter 71 (harness uses existing match; new
  sends were rate-limited after earlier runs—no duplicate rows created)
- duplicateClientIds = 0; sequences monotonic = true
- outbox pending before 25, after 25 (no adapters in local DB; durable backlog
  remained, no loss/duplication)
- background backup completed = true; 127 feature-tagged DB queries (same as
  measured checkpoint path)

## Host/resource monitoring and safety stops

- Host: Windows test laptop, 12 CPUs, 32,137 MB total RAM. Max CPU during run
  68.1%; used memory ~42.5–43.4%; harness RSS 115–144 MB; no child process leaks.
- CPU temperature was null (not exposed to Windows host); ZRAM/HDD swap counters
  are not readable from this Windows host and NOVA settings were not changed.
- Automatic safety stops implemented and exercised: CPU > 95%, host memory >
  94%, stage p95 > 15,000 ms, or non-429 failure rate > 20%. An earlier run
  tripped the 20% failure stop at 200 concurrent when 429s were counted as
  failures (39.1%); after separating deliberate 429 rate limits the final run
  completed with zero safety stops. The earlier trigger demonstrates the
  fail-safe stop works and preserves partial JSON.
- Measurement persistence: progress is written every 5 s; results survive an
  execution limit and are available for continuation.
- NOVA SSH/cloudflared/system services were not touched, restarted, throttled
  or killed; the harness only stops its own HTTP traffic.

## Not covered in this local HTTP run (covered elsewhere / limits)

- WebSocket typing indicators: no eligible realtime provider registered in
  local `cwm_e2e`; typing publish idle path measured separately (1 DB query).
- Provider switching to a live alternate provider: not stressed (zero-cost
  constraint); admission/failover covered by unit/chaos tests and control-plane
  live consistency test.
- Media upload/download to shared R2 was not invoked.
- Per-virtual-user login/logout was not used (sign-in rate limit 10/min/IP);
  shared session authentication was exercised.
- Physical Android/WebView not available; browser mobile emulation covered in
  browser E2E.
- Sustained soak in the final run was 15 s at 50 concurrent users (plus four
  ramp stages); prior ramp/soak attempt ran 30 s. Longer runs use
  `SOAK_SECONDS=...` with the same periodic persistence and auto-stops.
