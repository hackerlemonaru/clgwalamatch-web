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

## Release Candidate Addendum (2026-12-22)

Staging-only release-candidate deployment on NOVA; no reboot; SSH, cloudflared, swap, ZRAM, MGLRU and memory policies unchanged; production untouched; extra spend ₹0.

| Item                   | Final RC state                                                                                                                                                                                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployed revision      | `ba1218cd918755c8830683fed132d623174da037` (previous RC commits `e983aad`, `1863878`)                                                                                                                                                                                                               |
| Build ID               | `dDfi4yL8Qs352prRjTRIT` (Next.js production build)                                                                                                                                                                                                                                                  |
| API server.js sha256   | `9f75b0818a9f28dc5bb9b957e0c9b2624f144840ac8a853df8aed7c54c721165` (unchanged standalone server)                                                                                                                                                                                                    |
| Quota collector sha256 | `877adde8057482b5bc004db72c8b5b5f3e97f2598a36d98fcdb19bd24b17d330`                                                                                                                                                                                                                                  |
| Rollback directory     | `/var/lib/chatmesh/rollback/rc3-20261222T181813Z` (previous: `rc3-20261222T175505Z`)                                                                                                                                                                                                                |
| Services               | `chatmesh-pg`, `chatmesh-gateway`, `chatmesh-api`, `chatmesh-agent`, `chatmesh-outbox-worker`, `chatmesh-quota.timer`, `nova-cloudflared` all active                                                                                                                                                |
| Health                 | `/api/healthz` OK; `/api/readyz` `ok:true, db:up, mode:probe, pendingDeletions:0`; gateway health OK                                                                                                                                                                                                |
| Quota collector        | Fixed sequential-fetch timeout issue resolved; deploy runs completed with 40 samples; maintenance released expired reservations (20 first RC deploy, 2 at ba1218c deploy) and expired stale sessions 0; five realtime nodes admission allow, Neon/other unknown values kept null and admission stop |
| Timer                  | `chatmesh-quota.timer` scheduled (next run after deploy listed 18:30:24 UTC)                                                                                                                                                                                                                        |
| Verified flows         | Provider admission all PASS; full staging browser realtime 21/21 PASS; LiveKit fake-device WebRTC PASS both projects; R2 auth/delete PASS; token renewal PASS; Google OAuth initiation PASS; migration/backup rehearsal PASS                                                                        |
| Constraints            | No SSH, password, cloudflared, swap/ZRAM/MGLRU/memory or OS settings changed; no reboot                                                                                                                                                                                                             |
| Observations           | NOVA laptop `ata1` SATA link showed write timeouts and a hard reset during one browser run, stalling a Postgres commit for 37 seconds (caused one receipt 500 and 30 s statement timeout); host is a 3.3 GiB laptop and remains staging/recovery only                                               |

Rollback: restore `bin/chatmesh-quota.mjs` and `.next` from `/var/lib/chatmesh/rollback/rc3-20261222T181813Z` to `/opt/chatmesh/bin/` and `/opt/chatmesh/api/`, then `systemctl restart chatmesh-api`, `systemctl start chatmesh-quota.service`, and recheck health/readyz/gateway/quota samples. Production rollback is documented in `docs/chatmesh/production-deployment-rollback-runbook.md` and was not executed.
