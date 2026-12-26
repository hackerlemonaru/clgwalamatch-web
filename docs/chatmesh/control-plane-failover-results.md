# Control-Plane Failover Results — Phase 4B

> **2026-12-23 Phase 5 update:** signed `/v1/routing` discovery and endpoint failover/circuit-breaker
> evidence on all three controllers is in `docs/chatmesh/phase5-report.md` §2 (primary down, secondary
> down, all controllers unreachable, cached/expired lease). Authority remains operator-fenced; automatic
> authority takeover is still not enabled.

Date: 2026-12-21. Three independent Cloudflare Workers/Durable Objects (A, B, C)
are deployed and registered. Live evidence: `.secrets/control-plane-consistency.json`,
script `.secrets/control-plane-consistency.ts` (captured 08:27:15Z).

## Live three-replica protocol test

| Test                                                        | Observed result                                                                                                       |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Initial snapshots                                           | A/B/C all authorityEpoch 4, version 30, same payload hash `eb3563…d913f7`, ECDSA signature valid on all 3, consistent |
| Reconcile                                                   | Source A; all already current; no unavailable nodes                                                                   |
| Stale snapshot                                              | Older snapshot ignored; newer epoch/version selected (`staleIgnored: true`)                                           |
| Same-epoch conflict                                         | Flagged `same_epoch_conflict` (not silently accepted)                                                                 |
| Lease acquire / contention                                  | A acquired; competing holder rejected `LEASE_HELD`; expiry + reacquire + release passed                               |
| Simultaneous ownership change                               | Two controllers raced for same partition/epoch: exactly one accepted, other rejected `STALE_OWNERSHIP`                |
| Direct stale/conflicting/ahead ops to isolated controller B | `STALE_EPOCH` (409), `STALE_OWNERSHIP` (409), `EPOCH_AHEAD_OF_AUTHORITY` (409)                                        |
| Auxiliary controller ownership                              | Refused with `EPOCH_AHEAD_OF_AUTHORITY` when it tried to grant ownership ahead of authoritative epoch                 |
| Final state after reconcile                                 | Epoch 4, version 34, hash `4ecd88…b76ae29f`, all 3 snapshots valid and converged                                      |

Unit tests in `lib/chatmesh/control-plane/aux-controller.test.ts` (4/4 pass)
also cover stale snapshot, isolated controller refusal, expired ownership
refusal (`EXPIRED_CONTROL_SNAPSHOT_OWNERSHIP_REFUSED` even inside read grace),
and simultaneous race with one accept / one reject.

## Architecture and honest limitation

- Operational protocol verified: A/B/C exchange signed authority snapshots,
  majority/stale/conflict/lease rules reject minority or isolated write grants,
  and NOVA's auxiliary controller can only perform operations at/below the
  current authority epoch.
- **Limitation:** the HMAC signing key is shared with the Workers and the
  auxiliary controller trusts configured endpoints. There is no Worker-side
  quorum certificate or independent hardware key per replica. A compromised
  signer or a partition that hides all authoritative endpoints is mitigated by
  refusing ownership when authority cannot be established, not by cryptographic
  quorum proofs. Documented as a remaining production hardening item; not
  represented as a full BFT/quorum system.
