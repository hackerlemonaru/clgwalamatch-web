import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import {
  databasePlacements,
  inboxProjections,
  partitionTransfers,
  realtimeSessions,
  sessions,
  users,
} from "@/lib/db/schema";
import { withWriterContext } from "./context";
import { type DatabaseNodeAdapter } from "./adapters";
import {
  assertExclusiveRestoreAllowed,
  cleanupPartitionStaging,
  promoteStagedPartition,
  stagePartitionSnapshot,
  verifyStagedPartition,
} from "./partition-transfer";

export type Placement = {
  partitionKey: string;
  writerNodeId: string;
  canonicalNodeId: string | null;
  ownershipEpoch: number;
  routeEpoch: number;
  version: number;
  replicationState: string;
  migrationState: string;
  fencingToken: string | null;
  authorityValidUntil: Date | null;
};

export type TransferResult = {
  transferId: string;
  partitionKey: string;
  fromNodeId: string;
  toNodeId: string;
  fromEpoch: number;
  toEpoch: number;
  state: "completed";
  tables: number;
  rows: number;
  checksums: number;
  durationMs: number;
};

function partitionForConversationId(conversationId: string): string {
  const digest = createHash("sha256").update(conversationId).digest("hex");
  return `conv-${digest.slice(0, 2)}`;
}

/**
 * DatabaseMesh: authoritative per-partition placement, dedicated node pools,
 * fenced ownership transfer, verified recovery sync, cross-partition inbox
 * projection and cross-partition account revocation (Task 4 / B57).
 */
export class DatabaseMesh {
  private readonly adapters = new Map<string, DatabaseNodeAdapter>();
  private readonly control: ReturnType<typeof getDb>;

  constructor(input: {
    controlDb?: ReturnType<typeof getDb>;
    nodes: DatabaseNodeAdapter[];
  }) {
    this.control = input.controlDb ?? getDb();
    for (const node of input.nodes) this.adapters.set(node.id, node);
  }

  static partitionForConversation(conversationId: string): string {
    return partitionForConversationId(conversationId);
  }

  node(nodeId: string): DatabaseNodeAdapter {
    const adapter = this.adapters.get(nodeId);
    if (!adapter) throw new Error(`mesh_unknown_node:${nodeId}`);
    return adapter;
  }

  nodeIds(): string[] {
    return [...this.adapters.keys()];
  }

  async ensurePlacement(
    partitionKey: string,
    writerNodeId: string,
    epoch = 1,
  ): Promise<Placement> {
    const existing = await this.getPlacement(partitionKey);
    if (existing) return existing;
    this.node(writerNodeId);
    await this.control.insert(databasePlacements).values({
      partitionKey,
      writerNodeId,
      canonicalNodeId: writerNodeId,
      ownershipEpoch: epoch,
      routeEpoch: epoch,
      replicationState: "caught_up",
      migrationState: "steady",
      failoverEligible: true,
      lastValidatedAt: new Date(),
      fencingToken: randomUUID(),
      authorityValidUntil: new Date(Date.now() + 15_000),
      notes: "DatabaseMesh placement",
    });
    return (await this.getPlacement(partitionKey))!;
  }

  async getPlacement(partitionKey: string): Promise<Placement | null> {
    const [row] = await this.control
      .select()
      .from(databasePlacements)
      .where(eq(databasePlacements.partitionKey, partitionKey))
      .limit(1);
    if (!row) return null;
    if (!row.writerNodeId) throw new Error("mesh_placement_without_writer");
    return {
      partitionKey: row.partitionKey,
      writerNodeId: row.writerNodeId,
      canonicalNodeId: row.canonicalNodeId,
      ownershipEpoch: Number(row.ownershipEpoch),
      routeEpoch: row.routeEpoch,
      version: row.version,
      replicationState: row.replicationState,
      migrationState: row.migrationState,
      fencingToken: row.fencingToken ?? null,
      authorityValidUntil: row.authorityValidUntil
        ? new Date(row.authorityValidUntil)
        : null,
    };
  }

  /**
   * Executes a write operation on the current authoritative node for the
   * partition, with the writer epoch injected into the AsyncLocalStorage
   * context consumed by chat core fencing.
   */
  async runOnWriter<T>(
    partitionKey: string,
    fn: (db: DatabaseNodeAdapter["db"], placement: Placement) => Promise<T>,
  ): Promise<T> {
    const placement = await this.getPlacement(partitionKey);
    if (!placement) throw new Error(`mesh_unknown_partition:${partitionKey}`);
    // While a transfer is claimed, fencing, verifying or failed, the
    // placement does not grant write authority. Callers must pause and keep
    // the operation pending until promotion completes or rollback resumes.
    if (placement.migrationState !== "steady") {
      throw new Error(`mesh_writer_paused_fenced:state=${placement.migrationState}`);
    }
    const adapter = this.node(placement.writerNodeId);
    return withWriterContext({ partitionKey, epoch: placement.ownershipEpoch }, () =>
      fn(adapter.db, placement),
    );
  }

  /** Routes a conversation id to its partition key and authoritative node. */
  async routeConversation(
    conversationId: string,
  ): Promise<{ partitionKey: string; nodeId: string; epoch: number }> {
    const partitionKey = partitionForConversationId(conversationId);
    const placement = await this.ensureDefaultPlacementForPartition(partitionKey);
    return {
      partitionKey,
      nodeId: placement.writerNodeId,
      epoch: placement.ownershipEpoch,
    };
  }

  private async ensureDefaultPlacementForPartition(
    partitionKey: string,
  ): Promise<Placement> {
    const existing = await this.getPlacement(partitionKey);
    if (existing) return existing;
    const fallback =
      (await this.getPlacement("default")) ??
      (await this.ensurePlacement("default", this.nodeIds()[0]!));
    await this.control.insert(databasePlacements).values({
      partitionKey,
      writerNodeId: fallback.writerNodeId,
      canonicalNodeId: fallback.canonicalNodeId,
      ownershipEpoch: fallback.ownershipEpoch,
      routeEpoch: fallback.ownershipEpoch,
      replicationState: "caught_up",
      migrationState: "steady",
      failoverEligible: true,
      lastValidatedAt: new Date(),
      fencingToken: randomUUID(),
      authorityValidUntil: new Date(Date.now() + 15_000),
      notes: "DatabaseMesh derived placement",
    });
    return (await this.getPlacement(partitionKey))!;
  }

  /**
   * Verified ownership transfer between isolated PostgreSQL databases.
   *
   * Steps: compute new global epoch > all observed epochs -> fence source
   * (blocks old writers, waits for in-flight transactions) -> copy all tables
   * in a repeatable-read source snapshot -> verify row counts and row-content
   * checksums -> promote target fence epoch and placement -> advance source
   * fence again so the placement epoch can never write to the old node.
   *
   * On failure before promotion, writes stay paused (source fenced). Call
   * `rollbackTransfer` to resume the source with a strictly higher epoch.
   */
  async transferOwnership(input: {
    partitionKey: string;
    toNodeId: string;
    actor: string;
    onAfterFence?: () => Promise<void> | void;
    /** Test/chaos hooks. Production callers should not set these. */
    onAfterSync?: () => Promise<void> | void;
    onBeforePromote?: () => Promise<void> | void;
    onDuringCopy?: (table: string) => Promise<void> | void;
    onDuringImport?: () => Promise<void> | void;
  }): Promise<TransferResult> {
    const started = Date.now();
    const placement = await this.getPlacement(input.partitionKey);
    if (!placement) throw new Error(`mesh_unknown_partition:${input.partitionKey}`);
    const source = this.node(placement.writerNodeId);
    const target = this.node(input.toNodeId);
    if (source.id === target.id) throw new Error("mesh_same_node_transfer");
    const transferToken = randomUUID();
    const [sourceActive, targetActive] = await Promise.all([
      source.readFenceEpoch(input.partitionKey),
      target.readFenceEpoch(input.partitionKey),
    ]);
    const newEpoch =
      Math.max(
        placement.ownershipEpoch,
        placement.routeEpoch ?? 0,
        sourceActive ?? 0,
        targetActive ?? 0,
      ) + 1;

    const [transfer] = await this.control
      .insert(partitionTransfers)
      .values({
        partitionKey: input.partitionKey,
        fromNodeId: source.id,
        toNodeId: target.id,
        fromEpoch: placement.ownershipEpoch,
        toEpoch: newEpoch,
        state: "preparing",
      })
      .returning();
    if (!transfer) throw new Error("mesh_transfer_insert_failed");
    const transferId = transfer.id;

    const updateTransfer = async (
      state: string,
      fields: {
        failedStep?: string;
        details?: Record<string, unknown>;
        lastError?: string;
        cutoverAt?: Date;
        completedAt?: Date;
      } = {},
    ) => {
      await this.control
        .update(partitionTransfers)
        .set({
          state,
          ...(fields.failedStep ? { failedStep: fields.failedStep } : {}),
          ...(fields.details ? { details: fields.details } : {}),
          ...(fields.lastError ? { lastError: fields.lastError.slice(0, 500) } : {}),
          ...(fields.cutoverAt ? { cutoverAt: fields.cutoverAt } : {}),
          ...(fields.completedAt ? { completedAt: fields.completedAt } : {}),
        })
        .where(eq(partitionTransfers.id, transferId));
    };
    const claimVersion = placement.version + 1;
    let claimedByMe = false;
    let step = "claim_placement";
    try {
      // 0. Exclusive claim. Only one controller can move a steady placement
      //    into fencing at a given version. A concurrent transfer or rollback
      //    fails here before it touches any database fence or data. While
      //    migration_state != steady, runOnWriter pauses all affected writes.
      const claimed = await this.control
        .update(databasePlacements)
        .set({
          migrationState: "fencing",
          replicationState: "pending",
          fencedAt: new Date(),
          routeEpoch: newEpoch,
          fencingToken: transferToken,
          authorityValidUntil: null,
          version: claimVersion,
          updatedAt: new Date(),
          notes: `Transfer claimed ${source.id} -> ${target.id} at epoch ${newEpoch}`,
        })
        .where(
          and(
            eq(databasePlacements.partitionKey, input.partitionKey),
            eq(databasePlacements.version, placement.version),
            eq(databasePlacements.migrationState, "steady"),
          ),
        )
        .returning({ id: databasePlacements.id });
      if (claimed.length === 0) throw new Error("mesh_transfer_already_in_progress");
      claimedByMe = true;
      await updateTransfer("preparing", { details: { newEpoch, claimed: true } });

      // 1. Fence the source at newEpoch. The FOR SHARE lock in chat
      //    transactions makes this wait for any in-flight writer to finish.
      step = "fence_source";
      await source.setFenceEpoch(input.partitionKey, newEpoch, `${input.actor}:fence`);
      await updateTransfer("fenced", { details: { newEpoch } });
      await this.control
        .update(databasePlacements)
        .set({ replicationState: "pending", fencedAt: new Date(), routeEpoch: newEpoch })
        .where(
          and(
            eq(databasePlacements.partitionKey, input.partitionKey),
            eq(databasePlacements.version, claimVersion),
          ),
        );
      if (input.onAfterFence) await input.onAfterFence();

      // 2. Copy ONLY this partition into scoped staging tables on the target
      //    from a repeatable-read source snapshot. Unrelated partitions on
      //    the source and on the target are never read for replacement or
      //    truncated.
      step = "sync";
      const matchIds = input.partitionKey.startsWith("conv-")
        ? await this.resolveMatchIdsForPartition(input.partitionKey)
        : [input.partitionKey];
      const snapshot = await stagePartitionSnapshot({
        source,
        target,
        partitionKey: input.partitionKey,
        sourceEpoch: placement.ownershipEpoch,
        matchId: matchIds[0]!,
        matchIds,
        onProgress: async (table) => {
          if (input.onDuringCopy) await input.onDuringCopy(table);
        },
      });
      const tablesCount = Object.keys(snapshot.digests).length;
      await updateTransfer("syncing", {
        details: {
          newEpoch,
          tables: tablesCount,
          rows: snapshot.rows,
          stagingTransferId: snapshot.transferId,
          context: {
            matchId: snapshot.context.matchId,
            matchIds: snapshot.context.matchIds,
            members: snapshot.context.members,
          },
        },
      });
      if (input.onAfterSync) await input.onAfterSync();

      // 3. Verify staged content against the snapshot before touching target
      //    authoritative tables. Verify only the intended partition.
      step = "verify";
      let checksums = 0;
      checksums = await verifyStagedPartition(target, snapshot);
      await updateTransfer("verified", {
        details: {
          newEpoch,
          tables: tablesCount,
          rows: snapshot.rows,
          checksums,
          stagingTransferId: snapshot.transferId,
        },
      });
      await this.control
        .update(databasePlacements)
        .set({
          migrationState: "cutover",
          replicationState: "verified",
          lastValidatedAt: new Date(),
          lastCheckpointAt: new Date(),
          migrationTargetNodeId: target.id,
        })
        .where(
          and(
            eq(databasePlacements.partitionKey, input.partitionKey),
            eq(databasePlacements.version, claimVersion),
          ),
        );
      if (input.onBeforePromote) await input.onBeforePromote();

      // 4. Post-fence the source first, then promote the target's fence, then
      //    atomically import staged rows into target authoritative tables in
      //    one partition-scoped transaction, then switch the placement CAS.
      //    If any later step fails, staging remains for retry/cleanup and the
      //    still-paused placement makes rollback safe.
      step = "post_fence_source";
      await source.setFenceEpoch(
        input.partitionKey,
        newEpoch + 1,
        `${input.actor}:post_fence`,
      );
      step = "promote_target";
      await target.setFenceEpoch(input.partitionKey, newEpoch, `${input.actor}:promote`, {
        fencingToken: transferToken,
      });
      step = "promote_data";
      if (input.onDuringImport) await input.onDuringImport();
      const imported = await promoteStagedPartition({
        target,
        snapshot,
        recordBaselineFromNodeId: source.id,
        onAfterDelete: async () => {
          if (input.onDuringImport) await input.onDuringImport();
        },
      });
      step = "promote_placement";
      const updated = await this.control
        .update(databasePlacements)
        .set({
          writerNodeId: target.id,
          canonicalNodeId: target.id,
          ownershipEpoch: newEpoch,
          routeEpoch: newEpoch,
          migrationState: "steady",
          replicationState: "verified",
          migrationTargetNodeId: null,
          lastValidatedAt: new Date(),
          lastCheckpointAt: new Date(),
          fencedAt: null,
          fencingToken: transferToken,
          authorityValidUntil: new Date(Date.now() + 15_000),
          authorityHolder: input.actor,
          failoverEligible: true,
          version: claimVersion + 1,
          updatedAt: new Date(),
          notes: `Ownership transferred ${source.id} -> ${target.id} at epoch ${newEpoch}`,
        })
        .where(
          and(
            eq(databasePlacements.partitionKey, input.partitionKey),
            eq(databasePlacements.version, claimVersion),
            eq(databasePlacements.ownershipEpoch, placement.ownershipEpoch),
          ),
        )
        .returning({ id: databasePlacements.id });
      if (updated.length === 0) {
        throw new Error("mesh_placement_cas_failed");
      }

      // Cleanup is recoverable: if it fails or the process stops here, the
      // next transfer/rollback clears stale staging for this partition.
      step = "cleanup_staging";
      await cleanupPartitionStaging(target, input.partitionKey);
      await cleanupPartitionStaging(source, input.partitionKey);

      // The demoted source's old-epoch change log is superseded by the
      // target snapshot and is no longer read by replication (the writer is
      // now the target). Best-effort cleanup prevents stale log growth.
      try {
        await source.sql`delete from replication_changes where partition_key = ${input.partitionKey}`;
        await source.sql`delete from replication_work where partition_key = ${input.partitionKey}`;
      } catch {
        // Recoverable cleanup; retention/maintenance can remove leftovers.
      }

      const cutoverAt = new Date();
      await updateTransfer("completed", {
        cutoverAt,
        completedAt: new Date(),
        details: {
          newEpoch,
          tables: tablesCount,
          rows: snapshot.rows,
          checksums: imported.checksums,
          stagingTransferId: snapshot.transferId,
          stagingCleaned: true,
        },
      });
      return {
        transferId,
        partitionKey: input.partitionKey,
        fromNodeId: source.id,
        toNodeId: target.id,
        fromEpoch: placement.ownershipEpoch,
        toEpoch: newEpoch,
        state: "completed",
        tables: tablesCount,
        rows: snapshot.rows,
        checksums: imported.checksums,
        durationMs: Date.now() - started,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await updateTransfer("failed", { failedStep: step, lastError: message });
      // Leave the placement paused (rollback state) unless a later state
      // already moved past this claim; never silently resume writes.
      if (claimedByMe) {
        await this.control
          .update(databasePlacements)
          .set({
            migrationState: "rollback",
            replicationState: "failed",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(databasePlacements.partitionKey, input.partitionKey),
              eq(databasePlacements.version, claimVersion),
            ),
          )
          .catch(() => undefined);
      }
      throw new Error(`mesh_transfer_failed:${step}:${message}`);
    }
  }

  /**
   * Resumes the original source after a failed/paused transfer using a new
   * strictly higher epoch. Safe: old and new placement epochs both fail on the
   * source until it is explicitly promoted.
   */
  async rollbackTransfer(input: {
    partitionKey: string;
    actor: string;
  }): Promise<Placement> {
    const placement = await this.getPlacement(input.partitionKey);
    if (!placement) throw new Error(`mesh_unknown_partition:${input.partitionKey}`);
    const source = this.node(placement.writerNodeId);
    // Read every reachable node's fence, but never require an unreachable
    // target: post-fencing the source before promotion and recording the
    // claimed epoch in routeEpoch guarantee the next epoch is above any
    // fence that could have been written, even if a node is down.
    const probes = await Promise.allSettled(
      this.nodeIds().map(async (id) => this.node(id).readFenceEpoch(input.partitionKey)),
    );
    const reachableFences = probes.flatMap((result) =>
      result.status === "fulfilled" && result.value !== null ? [result.value] : [],
    );
    const nextEpoch =
      Math.max(placement.ownershipEpoch, placement.routeEpoch ?? 0, ...reachableFences) +
      1;
    const rollbackToken = randomUUID();
    await source.setFenceEpoch(input.partitionKey, nextEpoch, `${input.actor}:rollback`, {
      fencingToken: rollbackToken,
    });
    const updated = await this.control
      .update(databasePlacements)
      .set({
        writerNodeId: source.id,
        canonicalNodeId: source.id,
        ownershipEpoch: nextEpoch,
        routeEpoch: nextEpoch,
        migrationState: "steady",
        replicationState: "caught_up",
        migrationTargetNodeId: null,
        fencingToken: rollbackToken,
        authorityValidUntil: new Date(Date.now() + 15_000),
        fencedAt: null,
        version: placement.version + 1,
        updatedAt: new Date(),
        notes: `Rolled back to ${source.id} at epoch ${nextEpoch}`,
      })
      .where(
        and(
          eq(databasePlacements.partitionKey, input.partitionKey),
          eq(databasePlacements.version, placement.version),
        ),
      )
      .returning({ id: databasePlacements.id });
    if (updated.length === 0) throw new Error("mesh_rollback_cas_failed");
    // Recoverable cleanup: clear staging left by a failed transfer on every
    // reachable node (an unreachable node is cleaned by its next transfer).
    await Promise.allSettled(
      this.nodeIds().map((id) =>
        cleanupPartitionStaging(this.node(id), input.partitionKey),
      ),
    );
    return (await this.getPlacement(input.partitionKey))!;
  }

  /**
   * Resolves all conversation match ids for a derived partition key.
   * Partition keys are derived from match ids; more than one match can hash to
   * the same two-byte prefix, so callers must move the whole set.
   */
  private async resolveMatchIdsForPartition(partitionKey: string): Promise<string[]> {
    const known = await this.control
      .select({ partitionKey: databasePlacements.partitionKey })
      .from(databasePlacements)
      .where(eq(databasePlacements.partitionKey, partitionKey))
      .limit(1);
    if (!known[0]) throw new Error(`mesh_unknown_partition:${partitionKey}`);
    // The source node holds the partition's match rows. Find every match whose
    // derived partition key equals the requested key.
    for (const adapter of this.adapters.values()) {
      try {
        const rows = await adapter.sql<{ id: string }[]>`
          select id::text as id from matches order by id
        `;
        const matchIds = rows
          .map((row) => row.id)
          .filter((id) => partitionForConversationId(id) === partitionKey);
        if (matchIds.length > 0) return matchIds;
      } catch {
        // Ignore unreachable nodes.
      }
    }
    throw new Error(`mesh_partition_match_missing:${partitionKey}`);
  }

  /**
   * B73 guard wrapper: whole-database restore is a separate operation and is
   * allowed only for an exclusively allocated, allowlisted recovery target.
   */
  async restoreWholeDatabaseExclusive(input: {
    targetNodeId: string;
    targetUrl: string;
    confirmedExclusiveTarget: boolean;
    allowlistHosts?: string[];
    isControlDatabase?: boolean;
  }): Promise<never> {
    const placements = await this.control
      .select({ id: databasePlacements.id })
      .from(databasePlacements)
      .where(eq(databasePlacements.writerNodeId, input.targetNodeId));
    assertExclusiveRestoreAllowed({
      targetUrl: input.targetUrl,
      confirmedExclusiveTarget: input.confirmedExclusiveTarget,
      allowlistHosts: input.allowlistHosts,
      placementCountForTarget: placements.length,
      isControlDatabase: input.isControlDatabase,
    });
    throw new Error("whole_db_restore_not_implemented_in_partition_transfer");
  }

  /**
   * Cross-partition inbox projection: reads each node's authoritative inbox
   * rows for a user and rebuilds a derived, non-authoritative merged projection
   * in the control database.
   */
  async rebuildInboxProjection(userId: string): Promise<
    {
      matchId: string;
      partitionKey: string;
      lastActivityAt: string;
      payload: Record<string, unknown>;
    }[]
  > {
    const merged: {
      matchId: string;
      partitionKey: string;
      lastActivityAt: string;
      payload: Record<string, unknown>;
    }[] = [];
    for (const [nodeId, adapter] of this.adapters) {
      const rows = await adapter.sql<
        {
          match_id: string;
          last_activity_at: Date | string;
          last_preview: string | null;
          last_message_id: string | null;
          last_from_me: boolean;
          unread_count: number;
          last_read_sequence: string;
          last_delivered_sequence: string;
          revision: number;
        }[]
      >`
        select match_id, last_activity_at, last_preview, last_message_id, last_from_me,
               unread_count, last_read_sequence::text, last_delivered_sequence::text, revision
        from conversation_inbox
        where user_id = ${userId}
        order by last_activity_at desc
      `;
      for (const row of rows) {
        // Only the authoritative writer for that conversation's partition
        // contributes its inbox row; replicated copies on standby nodes are
        // ignored so each match appears once (cross-partition projection).
        const partitionKey = partitionForConversationId(row.match_id);
        const placement = await this.getPlacement(partitionKey);
        if (placement && placement.writerNodeId !== nodeId) continue;
        const payload = {
          lastPreview: row.last_preview,
          lastMessageId: row.last_message_id,
          lastFromMe: row.last_from_me,
          unreadCount: row.unread_count,
          lastReadSequence: Number(row.last_read_sequence),
          lastDeliveredSequence: Number(row.last_delivered_sequence),
          revision: row.revision,
          sourceNodeId: nodeId,
        };
        const lastActivityAt = new Date(row.last_activity_at);
        merged.push({
          matchId: row.match_id,
          partitionKey: nodeId,
          lastActivityAt: lastActivityAt.toISOString(),
          payload,
        });
        await this.control
          .insert(inboxProjections)
          .values({
            userId,
            matchId: row.match_id,
            partitionKey: nodeId,
            payload,
            lastActivityAt,
            rebuiltAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [inboxProjections.userId, inboxProjections.matchId],
            set: {
              partitionKey: nodeId,
              payload,
              lastActivityAt,
              rebuiltAt: new Date(),
            },
          });
      }
    }
    merged.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    return merged;
  }

  /**
   * Cross-partition account deletion and revocation: every node holding data
   * for the user gets realtime leases revoked, auth sessions removed and the
   * user soft-deleted in one transaction per node. Returns a per-node summary;
   * a failure on any node is reported and never silently ignored.
   */
  async deleteAccountEverywhere(userId: string): Promise<{
    ok: boolean;
    nodes: {
      nodeId: string;
      revokedLeases: number;
      deletedSessions: number;
      ok: boolean;
      error?: string;
    }[];
  }> {
    const results: {
      nodeId: string;
      revokedLeases: number;
      deletedSessions: number;
      ok: boolean;
      error?: string;
    }[] = [];
    for (const [nodeId, adapter] of this.adapters) {
      try {
        const summary = await adapter.db.transaction(async (tx) => {
          const revoked = await tx
            .update(realtimeSessions)
            .set({ state: "revoked", revokedAt: new Date(), endedAt: new Date() })
            .where(
              and(
                eq(realtimeSessions.userId, userId),
                eq(realtimeSessions.state, "active"),
              ),
            )
            .returning({ id: realtimeSessions.id });
          const deleted = await tx
            .delete(sessions)
            .where(eq(sessions.userId, userId))
            .returning({ id: sessions.id });
          await tx
            .update(users)
            .set({ deletedAt: new Date(), updatedAt: new Date() })
            .where(eq(users.id, userId));
          return { revokedLeases: revoked.length, deletedSessions: deleted.length };
        });
        results.push({ nodeId, ...summary, ok: true });
      } catch (error) {
        results.push({
          nodeId,
          revokedLeases: 0,
          deletedSessions: 0,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { ok: results.every((item) => item.ok), nodes: results };
  }

  async recentTransfers(partitionKey: string) {
    return this.control
      .select()
      .from(partitionTransfers)
      .where(eq(partitionTransfers.partitionKey, partitionKey))
      .orderBy(desc(partitionTransfers.startedAt))
      .limit(10);
  }
}

export { DatabaseNodeAdapter, applyMigrationsToUrl } from "./adapters";
