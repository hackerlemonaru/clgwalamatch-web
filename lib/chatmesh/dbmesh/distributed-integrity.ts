/** Pure continuity and replication checks used by the DatabaseMesh integrity script. */
export type ConversationCheckInput = {
  conversationId: string;
  streamPresent: boolean;
  streamLastSequence: number | null;
  /** Events below this sequence may be pruned by retention (default 1 = full history). */
  minReplaySequence?: number | null;
  eventsCount: number;
  eventsMinSequence: number | null;
  eventsMaxSequence: number | null;
  duplicateSequences: number;
  sequenceGaps: number;
  messagesCount: number;
  messageCreatedEvents: number;
  duplicateClientIds: number;
  inboxRows: number;
  lastReadSequence: number | null;
  lastDeliveredSequence: number | null;
  receiptEvents: number;
  maxReceiptSequence: number | null;
  /** Created events for active users whose message row is absent. */
  orphanCreatedEvents: number;
  /** Created events explained by account erasure; not violations. */
  erasedCreatedEvents?: number;
  /** Soft-deleted (tombstoned) message rows that remain present. */
  tombstonedMessages?: number;
};

export type ConversationCheckResult = {
  ok: boolean;
  failures: string[];
};

export function evaluateConversationIntegrity(
  input: ConversationCheckInput,
): ConversationCheckResult {
  const failures: string[] = [];
  const last = input.streamLastSequence ?? 0;
  const retentionFloor = Math.max(1, Number(input.minReplaySequence ?? 1) || 1);
  if (!input.streamPresent && (input.eventsCount > 0 || input.messagesCount > 0)) {
    failures.push("conversation_stream_missing");
  }
  if (input.duplicateSequences > 0)
    failures.push(`duplicate_event_sequences:${input.duplicateSequences}`);
  if (input.sequenceGaps > 0) failures.push(`event_sequence_gaps:${input.sequenceGaps}`);
  if (input.duplicateClientIds > 0)
    failures.push(`duplicate_client_ids:${input.duplicateClientIds}`);
  if (input.orphanCreatedEvents > 0)
    failures.push(`orphan_message_created_events:${input.orphanCreatedEvents}`);
  if ((input.tombstonedMessages ?? 0) > input.messagesCount) {
    failures.push(
      `tombstone_count_exceeds_messages:${input.tombstonedMessages}>${input.messagesCount}`,
    );
  }
  // Retention can prune old message.created events while message rows remain.
  const createdEventsMayBePruned = retentionFloor > 1;
  if (input.messagesCount !== input.messageCreatedEvents) {
    const extraCreatedEvents = input.messageCreatedEvents > input.messagesCount;
    if (extraCreatedEvents || !createdEventsMayBePruned) {
      failures.push(
        `message_created_event_count_mismatch:${input.messagesCount}!=${input.messageCreatedEvents}`,
      );
    }
  }
  if ((input.eventsMaxSequence ?? 0) > last) {
    failures.push(
      `stream_last_sequence_behind_events:${last}<${input.eventsMaxSequence}`,
    );
  }
  // If every event at or below the floor was pruned, an empty event set is valid.
  const eventsFullyPruned = last > 0 && input.eventsCount === 0 && retentionFloor > last;
  if (last > 0 && input.eventsCount === 0 && !eventsFullyPruned)
    failures.push("events_missing_for_nonempty_stream");
  if (input.inboxRows !== 2 && input.messagesCount > 0) {
    failures.push(`inbox_projection_rows:${input.inboxRows}`);
  }
  if ((input.lastReadSequence ?? 0) > last)
    failures.push("inbox_last_read_ahead_of_stream");
  if ((input.lastDeliveredSequence ?? 0) > last) {
    failures.push("inbox_last_delivered_ahead_of_stream");
  }
  if (input.maxReceiptSequence !== null && input.maxReceiptSequence > last) {
    failures.push("receipt_sequence_ahead_of_stream");
  }
  return { ok: failures.length === 0, failures };
}

/**
 * B75 safe log retention deletes acknowledged replication_changes rows. The
 * surviving max(id) can therefore be 0 or below a target checkpoint even when
 * that checkpoint is valid. This helper remains useful for reporting the
 * global sequence high-water mark, but it is only an upper bound (B112), not
 * partition-specific proof of acknowledged progress.
 */
export function writerChangeHighWaterMark(
  maxRemainingId: number,
  sequenceLastValue: number,
): number {
  const remaining = Number.isFinite(maxRemainingId) ? Math.max(0, maxRemainingId) : 0;
  const issued = Number.isFinite(sequenceLastValue) ? Math.max(0, sequenceLastValue) : 0;
  return Math.max(remaining, issued);
}

export type PartitionLogRange = {
  minId: number;
  maxId: number;
  rowCount: number;
};

export type CheckpointEvidenceInput = {
  placementEpoch: number;
  checkpointSourceEpoch: number | null;
  checkpointLastChangeId: number;
  /** Remaining replication_changes rows for this partition on the writer. */
  partitionLog: PartitionLogRange | null;
  /** Verified baseline on the target for this writer, if any. */
  baseline: { verified: boolean; baselineEpoch: number } | null;
  /** Control mirror acknowledgment row for this writer and epoch, if matching. */
  controlAck: { writerEpoch: number; lastChangeId: number } | null;
  /** Global replication sequence last_value: upper bound only, never sole proof. */
  globalSequenceLast: number;
};

export type CheckpointEvidenceResult = {
  ok: boolean;
  evidence: string;
  retentionBoundary: number | null;
  failures: string[];
};

/**
 * B112: prove a target checkpoint against partition-specific evidence:
 * - remaining partition log range and its retention boundary,
 * - a matching control-plane acknowledged progress watermark,
 * - or a verified baseline at the current epoch with no later changes.
 * A node-wide sequence last_value is recorded only as an upper bound.
 */
export function evaluateCheckpointEvidence(
  input: CheckpointEvidenceInput,
): CheckpointEvidenceResult {
  const failures: string[] = [];
  let evidence = "none";
  let retentionBoundary: number | null = null;
  if (input.checkpointSourceEpoch === null) {
    failures.push("replication_checkpoint_missing");
  } else if (input.checkpointSourceEpoch < input.placementEpoch) {
    failures.push(
      `replication_checkpoint_stale_epoch:${input.checkpointSourceEpoch}<${input.placementEpoch}`,
    );
  } else if (input.checkpointSourceEpoch > input.placementEpoch) {
    failures.push(
      `replication_checkpoint_ahead_of_writer_epoch:${input.checkpointSourceEpoch}>${input.placementEpoch}`,
    );
  } else {
    const checkpoint = Math.max(0, Number(input.checkpointLastChangeId) || 0);
    const log = input.partitionLog;
    const controlMatches =
      input.controlAck !== null && input.controlAck.writerEpoch === input.placementEpoch;
    if (log && log.rowCount > 0) {
      retentionBoundary = log.minId;
      if (checkpoint > log.maxId) {
        failures.push(
          `replication_checkpoint_ahead_of_partition_log:${checkpoint}>${log.maxId}`,
        );
      } else if (checkpoint > Math.max(0, input.globalSequenceLast)) {
        failures.push(
          `replication_checkpoint_ahead_of_global_sequence:${checkpoint}>${input.globalSequenceLast}`,
        );
      } else if (checkpoint === 0 && log.minId > 1) {
        failures.push(`replication_checkpoint_evidence_missing:log_min=${log.minId}`);
      } else if (checkpoint < log.minId) {
        evidence = "partition_log_retention_boundary";
      } else {
        evidence = "partition_log_window";
      }
    } else if (controlMatches) {
      const ack = Math.max(0, Number(input.controlAck?.lastChangeId) || 0);
      if (ack > checkpoint) {
        failures.push(`target_checkpoint_behind_control:${checkpoint}<${ack}`);
      } else if (ack < checkpoint) {
        failures.push(`replication_checkpoint_ahead_of_control_ack:${checkpoint}>${ack}`);
      } else {
        evidence = "control_acknowledged_progress";
      }
    } else if (
      input.baseline?.verified &&
      input.baseline.baselineEpoch === input.placementEpoch &&
      checkpoint === 0
    ) {
      evidence = "verified_baseline_snapshot";
    } else if (
      input.baseline?.verified &&
      input.baseline.baselineEpoch === input.placementEpoch &&
      checkpoint > 0
    ) {
      failures.push(
        "replication_checkpoint_evidence_missing:no_partition_log_or_control_ack",
      );
    } else {
      failures.push("replication_checkpoint_evidence_missing");
    }
  }
  return { ok: failures.length === 0, evidence, retentionBoundary, failures };
}

export type ReplicaConversationInput = {
  placementState: string;
  targetPresent: boolean;
  targetMessages: number;
  targetLastSequence: number | null;
  targetEvents: number;
  targetMinReplaySequence?: number | null;
  writerMessages: number;
  writerLastSequence: number | null;
  writerEvents: number;
};

export type ReplicaConversationResult = {
  ok: boolean;
  classification: "safe" | "catching_up" | "unsafe" | "missing";
  failures: string[];
};

const SAFE_REPLICA_STATES = new Set(["verified", "caught_up"]);
const CATCHING_UP_STATES = new Set(["catching_up", "pending", "streaming", "syncing"]);

/**
 * B113: an expected replica must not silently pass when missing, behind or in
 * an unsafe state. Catching-up replays are labeled separately from unsafe
 * replicas, but still fail the release integrity gate until data converges.
 */
export function evaluateReplicaConversation(
  input: ReplicaConversationInput,
): ReplicaConversationResult {
  const failures: string[] = [];
  const state = input.placementState || "unknown";
  const stateSafe = SAFE_REPLICA_STATES.has(state);
  const catchingUp = CATCHING_UP_STATES.has(state);
  if (!stateSafe && !catchingUp) {
    failures.push(`replication_state_unsafe:${state}`);
  }
  const writerSeq = input.writerLastSequence ?? 0;
  const writerHasData = input.writerMessages > 0 || writerSeq > 0;
  if (!input.targetPresent) {
    if (writerHasData) failures.push(`replica_conversation_missing:${state}`);
    const classification: ReplicaConversationResult["classification"] =
      failures.length === 0 && stateSafe
        ? "safe"
        : catchingUp
          ? "catching_up"
          : "missing";
    return { ok: failures.length === 0, classification, failures };
  }
  const targetSeq = input.targetLastSequence ?? 0;
  if (targetSeq < writerSeq || input.targetMessages < input.writerMessages) {
    failures.push(
      `replica_behind_writer:target_seq=${targetSeq}<writer_seq=${writerSeq}:target_messages=${input.targetMessages}<writer_messages=${input.writerMessages}`,
    );
  }
  if (targetSeq > writerSeq || input.targetMessages > input.writerMessages) {
    failures.push(
      `replica_ahead_of_writer:target_seq=${targetSeq}>writer_seq=${writerSeq}:target_messages=${input.targetMessages}>writer_messages=${input.writerMessages}`,
    );
  }
  if (
    targetSeq === writerSeq &&
    input.targetEvents !== input.writerEvents &&
    Math.max(1, Number(input.targetMinReplaySequence ?? 1) || 1) <= 1
  ) {
    failures.push(
      `replica_event_count_mismatch:target=${input.targetEvents}!=writer=${input.writerEvents}`,
    );
  }
  const classification: ReplicaConversationResult["classification"] =
    failures.length === 0 ? "safe" : catchingUp ? "catching_up" : "unsafe";
  return { ok: failures.length === 0, classification, failures };
}
