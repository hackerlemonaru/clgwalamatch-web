# DatabaseMesh Failover Test Results — Phase 4B

Date: 2026-12-21. Branch: `feat/chatmesh`. Scope: staging only; production `main`,
production records and production deployments were not touched. Extra spend: ₹0.

## Live two-project neon drill (passed)

Command (credentials through the existing NOVA control-plane tunnel; allowlist
restricted to the two disposable staging endpoints and database `neondb`):

```bash
DATABASE_URL=postgres://chatmesh@127.0.0.1:55433/cwm \
CHAT_DBMESH_DRILL_ALLOWED_HOSTS=ep-jolly-wind-bip53ioc.c-5.ap-southeast-1.aws.neon.tech,ep-dawn-hill-biswjdz5.c-5.ap-southeast-1.aws.neon.tech \
CHAT_DBMESH_DRILL_ALLOWED_DATABASES=neondb \
npx tsx scripts/chatmesh/dbmesh-failover.ts --drill
```

Result (`passed: true`, elapsed `634,974 ms`, exit code 0, stderr progress
preserved in `.secrets/dbmesh-live-drill.err`, JSON in `.secrets/dbmesh-live-drill.json`):

| Check                                 | Observed result                                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Migrations / ping A + B               | 18 skipped on each; both ping ok                                                                        |
| 100 message commits                   | 100 rows, contiguous sequences, 100 unique clientIds                                                    |
| Exclusive drill lock                  | PostgreSQL advisory lock acquired/released on control DB (concurrent drill rejected)                    |
| In-flight transaction during transfer | Transfer blocked by pre-transfer transaction (`blockedByPreTransferTx: true`)                           |
| Snapshot copy A→B                     | 53 tables, 715 rows, 53 checksums, 64,255 ms, epoch 1→2                                                 |
| Old/parallel writer fencing           | Pre-fence writer rejected (`fencedWriterRejected`), pending attempt rejected                            |
| Pending retry / stable clientId       | Pending message retry succeeded at sequence 101 with same clientId; 101 unique clientIds, no duplicates |
| No lost acknowledged messages         | All A-acknowledged rows present on B                                                                    |
| Target promotion                      | Writer B, ownership epoch 2, 101 rows on B, contiguous                                                  |
| Old writer rejection after promotion  | Epoch 1 and epoch 2 writes rejected; fence advance rejected; A still had 100 rows                       |
| Inbox projection recovery             | 1 conversation inbox entry published                                                                    |
| Cross-partition deletion/revocation   | Both mesh node partitions returned ok (0 active leases/sessions to revoke)                              |
| Recovery back to A                    | Completed in 70,769 ms, epoch 4, 102 rows on A, contiguous, unique clientIds, old B writer rejected     |

## Hardening implemented and verified by automated chaos tests

`lib/chatmesh/dbmesh/mesh.ts` (commit `50d4982`):

- `transferOwnership` takes an exclusive CAS claim on placement version + steady
  state (second controller gets `mesh_transfer_already_in_progress`); all writes
  pause while `migrationState !== steady`.
- Source fence at the new epoch with `FOR SHARE` serialization; snapshot-consistent
  checksums/ecc computed in a `repeatable read` transaction; set-based copy with
  `jsonb_populate_recordset` (500-row chunks); target verification; source post-fence
  advance; target promotion; placement CAS. Failures leave placement rolled back/
  paused, and only the claimant writes rollback state.
- `rollbackTransfer` computes the next epoch from placement ownership/route epochs
  and reachable fences (tested with target offline). Adapters have bounded connect/
  idle/statement timeouts; IPv4-first DNS order avoids flaky IPv6 timeouts.
- `scripts/chatmesh/dbmesh-failover.ts` strict allowlist rejects control/prod
  markers and identical databases, and uses an exclusive PostgreSQL advisory lock.

`lib/chatmesh/dbmesh/mesh.chaos.test.ts` (5/5 passing with `TEST_DATABASE_URL`):

1. Source unreachable during sync.
2. Target crashes before promotion; rollback succeeds while target is offline.
3. Control-plane failure during placement promotion.
4. Two controllers race to B and C; only one transfer wins.
5. Network partition separates old/new writers: old writer rejected, committed-
   before-ack retry returns same message (idempotent), recovery preserves rows.

Standard mesh test: `mesh.test.ts` 1/1 passing. Full failover suite result:
`4 files / 20 tests passed` (mesh, chaos, backup crypto, control-plane aux).

## Important limits

- If exclusive ownership cannot be guaranteed, transfer/rollback pauses and
  affected writes remain pending; no split-brain write path is permitted.
- The live drill used two staging endpoints (A2 `neon-chatmesh-a2`, A3B
  `neon-chatmesh-a3b`); production connectivity was never used.
- Backup RPO remains daily (≤24 h); DatabaseMesh is failover, not point-in-time
  history. Control-plane trust limitation is recorded in
  `control-plane-failover-results.md`.
