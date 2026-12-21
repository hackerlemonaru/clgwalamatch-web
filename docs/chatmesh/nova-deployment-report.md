# NOVA Deployment Report — Phase 4B

Date: 2026-12-21. Constraints respected: no laptop reboot, no SSH or tunnel
configuration changes, no changes to ZRAM/HDD swap/writeback/MGLRU/memory
controller/systemd settings. SSH, cloudflared and existing NOVA services were
not restarted or killed by Phase 4B work.

## Components verified

| Component                       | Status / evidence                                                                                                                                                                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NOVA staging PostgreSQL         | Reached over existing SSH tunnel only (`127.0.0.1:55433` → NOVA local `55432`, control DB `cwm`); 18 migrations applied; live two-project DatabaseMesh drill used it as control DB with advisory lock, completed and released lock |
| NOVA WebSocket gateway          | Existing staging gateway healthy; prior gateway benchmark (500 concurrent, 1000/1000 frames, RSS ~70 MiB, 0 leaked connections) retained; Phase 4B did not alter gateway systemd/memory settings                                   |
| NOVA auxiliary controller       | Connected to control plane A/B/C, observed consistent epoch 4/version 30 state; isolated ownership attempt rejected `EPOCH_AHEAD_OF_AUTHORITY` (409)                                                                               |
| Cloudflare control planes A/B/C | 3 Workers/DOs deployed and registered; live consistency test passed (see `control-plane-failover-results.md`)                                                                                                                      |
| NOVA backup artifact            | Encrypted bundle copied to local `.secrets/backups/nova-4b`; restore drill verified 54 tables, 7,929 rows, 14/14 critical checksums, 0 count mismatches, 10.97 s restore; streaming AES-256-GCM chunked v2 encryption              |
| Outbox fix / patching           | Deployment/patch artifacts remain under gitignored `.secrets`; no production services touched                                                                                                                                      |

## Tunnel / process hygiene

- The existing tunnel and staging services were left intact during verification.
- Any local test processes, Chrome profiles, dev/next servers and SQL test pools
  used by Phase 4B are owned by this workspace and were stopped only after
  verification; no production process was terminated.
- Local Postgres test databases (`cwm_test`, `cwm_e2e`, `cwm_restore_4b`) remain
  separate from production and from Neon staging projects.
- Deployed code reference: `feat/chatmesh` commits `d503b7b`, `50d4982`,
  `2695ba9` plus the Phase 4B report commit; Next.js 15.5.29 production build.

## Limitations

- Live provider/API checks used staging accounts only; recurring spend ₹0.
- NOVA host-level kernel/memory tuning was intentionally not measured or changed
  in this phase; resource safety stops in the soak harness monitor host CPU/RAM
  and never touch OS services.
- Physical Android/WebView testing was not available on NOVA or the laptop.
- NOVA local restore was validated from the encrypted artifact; a separate
  laptop-unavailable physical teardown was not performed, so the documented
  path is restore of the encrypted artifact on any host with the key.
