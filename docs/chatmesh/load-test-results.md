# Load Test Results — Phase 4

Date: 2026-12-21. All tests were run **locally** against the laptop gateway on
`127.0.0.1:18787` with synthetic tokens; no live Ably, Supabase or Neon quota
was consumed for load. The supplied Ably accounts were left at near-zero usage
after the Dec 20 incident.

## 1. Gateway WebSocket load (local Node gateway, `scripts/chatmesh/load-gateway.mjs`)

Command environment:

```
GATEWAY_MAX_PENDING_PER_IP=100
CHAT_REALTIME_TOKEN_SECRET=<test-secret>
CHATMESH_LAPTOP_NODE_SECRET=<test-secret>
LOAD_USERS=25,50,100,200,500
LOAD_PUBLISHES=2
LOAD_PUBLISH_GAP_MS=150
```

Each level: open N authenticated WebSockets, each subscribed to one channel,
publish 2 hints through `POST /publish` with the node secret, measure connect
and delivery latencies, then close and confirm `connections` returns to 0.

| Concurrent users | Connected | Failed | Connect p50 (ms) | Connect p95 (ms) | Connect p99 (ms) | Hint frames received | Delivery p50 (ms) | Delivery p95 (ms) | Gateway RSS before → after (MiB) | Connections after teardown |
| ---------------- | --------- | ------ | ---------------- | ---------------- | ---------------- | -------------------- | ----------------- | ----------------- | -------------------------------- | -------------------------- |
| 25               | 25        | 0      | 30.73            | 32.04            | 35.51            | 50/50                | 14.46             | 18.32             | 60 → 63                          | 0                          |
| 50               | 50        | 0      | 24.55            | 37.69            | 38.98            | 100/100              | 10.50             | 19.47             | 63 → 64                          | 0                          |
| 100              | 100       | 0      | 26.04            | 30.03            | 30.12            | 200/200              | 12.14             | 19.63             | 64 → 64                          | 0                          |
| 200              | 200       | 0      | 23.13            | 28.71            | 29.13            | 400/400              | 21.88             | 22.31             | 64 → 63                          | 0                          |
| 500              | 500       | 0      | 22.11            | 29.50            | 32.74            | 1000/1000            | 27.67             | 36.00             | 61 → 70                          | 0                          |

Final gateway health after all levels: `connections: 0`, `pending: 0`,
`publishes: 10`, `delivered: 1750`, `authFailures: 0`, `audienceFailures: 0`,
`slowConsumers: 0`, `pongTimeouts: 0`, `rss: 70 MiB` (max gateway limit 750).

Notes:

- Before the pending-slot fix, 25-connection batches were partially rejected
  at `GATEWAY_MAX_PENDING_PER_IP` because authenticated sockets kept holding a
  "pending" slot. Fixed: the pending slot is released at authentication, so the
  per-IP cap limits only unauthenticated sockets awaiting auth.
- With the default `GATEWAY_MAX_PENDING_PER_IP=20` and a 25-at-once batch,
  5 sockets per batch are intentionally rejected with 4029 (capacity). This is
  the intended unauthenticated flood protection, not a leak. Load runs used
  batch 25 with the cap raised locally.
- Earlier run without `aud` in synthetic tokens produced 702 audience
  rejections; `load-gateway.mjs` now signs the required audience. This
  confirmed audience validation works.

## 2. Automated test suite (local Postgres + local gateway)

`TEST_DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm_test npx vitest run`
→ **23 files, 138 tests passed** (28.8 s).

Relevant coverage:

- centralized connection manager: shared connection, ref counting, 400
  navigations bounded to ≤1 live connection, provider switch after loss,
  unhealthy detection, auth-failure loop stop, config change, expired token
  guard, disconnect, two-tab leader election;
- gateway: auth/channel scoping, token expiry close (4008), audience rejection,
  unauthenticated publish rejection;
- dispatch: per-destination partial-success no-resend, retry/backoff, session
  selection, quota exclusion, drain exclusion;
- core chat: 100 concurrent duplicate sends → identical ACK, contiguous unique
  sequences, >200 event replay/paging/reset;
- registry: verify-before-healthy, operator state protection, quota samples and
  90% emergency stop.

## 3. HTTP load, chaos, browser E2E

- HTTP load (`scripts/chatmesh/load-http.mjs`) and core benchmark
  (`scripts/chatmesh/bench-core.ts`) were **not run** in this pass against a
  running Next server; the Next production build succeeded.
- Chaos drills: gateway expiry and auth-failure/provider-switch were exercised
  by tests; DB-outage, backup-crash and multi-worker claim races were not
  fault-injected (see `failure-recovery-matrix.md`).
- Browser E2E (headless Chrome CDP) and real Android WebView testing were
  **not run**. This is a known acceptance gap.

## 4. Resource observations

- Gateway RSS grew from 60 MiB idle to 70 MiB at 500 concurrent connections
  with 1,000 delivered frames, then returned to 0 active connections.
- No ZRAM/HDD swap pressure was measured during these runs (gateway process
  only, no Postgres/backup concurrency).
- Laptop independent inspection (2026-12-21, before these local runs):
  available RAM 2,437 MiB, used 926 MiB, CPU load 0.08/0.09/0.07, HDD 25 °C,
  SMART passed, HDD swap 0, ZRAM ~676 KiB.

These results show the gateway transport handles 500 local connections on this
laptop with low memory. They do **not** prove 500-user end-to-end capacity of
the database, Ably, Supabase or Cloudflare paths.
