import { describe, expect, it } from "vitest";
import {
  evaluateCheckpointEvidence,
  evaluateConversationIntegrity,
  evaluateReplicaConversation,
  writerChangeHighWaterMark,
  type ConversationCheckInput,
} from "./distributed-integrity";

function clean(overrides: Partial<ConversationCheckInput> = {}): ConversationCheckInput {
  return {
    conversationId: "11111111-1111-4111-8111-111111111111",
    streamPresent: true,
    streamLastSequence: 5,
    minReplaySequence: 1,
    eventsCount: 5,
    eventsMinSequence: 1,
    eventsMaxSequence: 5,
    duplicateSequences: 0,
    sequenceGaps: 0,
    messagesCount: 3,
    messageCreatedEvents: 3,
    duplicateClientIds: 0,
    inboxRows: 2,
    lastReadSequence: 4,
    lastDeliveredSequence: 5,
    receiptEvents: 2,
    maxReceiptSequence: 5,
    orphanCreatedEvents: 0,
    erasedCreatedEvents: 0,
    tombstonedMessages: 0,
    ...overrides,
  };
}

describe("distributed integrity conversation checks (B97/B114)", () => {
  it("passes a contiguous canonical conversation", () => {
    expect(evaluateConversationIntegrity(clean())).toEqual({ ok: true, failures: [] });
  });

  it("detects gaps, duplicates, missing inbox projections and ahead receipts", () => {
    const result = evaluateConversationIntegrity(
      clean({
        sequenceGaps: 2,
        duplicateSequences: 1,
        inboxRows: 1,
        duplicateClientIds: 1,
        orphanCreatedEvents: 1,
        maxReceiptSequence: 9,
        lastReadSequence: 8,
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(
      expect.arrayContaining([
        "duplicate_event_sequences:1",
        "event_sequence_gaps:2",
        "duplicate_client_ids:1",
        "orphan_message_created_events:1",
        "inbox_projection_rows:1",
        "inbox_last_read_ahead_of_stream",
        "receipt_sequence_ahead_of_stream",
      ]),
    );
  });

  it("requires message.created events to match messages", () => {
    const result = evaluateConversationIntegrity(clean({ messageCreatedEvents: 2 }));
    expect(result.failures).toContain("message_created_event_count_mismatch:3!=2");
  });

  it("accepts tombstones and erased-account event gaps without hiding active orphans", () => {
    const tombstoned = evaluateConversationIntegrity(
      clean({ tombstonedMessages: 1, erasedCreatedEvents: 1 }),
    );
    expect(tombstoned.ok).toBe(true);
    const activeOrphan = evaluateConversationIntegrity(
      clean({ orphanCreatedEvents: 1, erasedCreatedEvents: 2 }),
    );
    expect(activeOrphan.failures).toContain("orphan_message_created_events:1");
  });

  it("accounts for event retention pruning without hiding extra created events", () => {
    const pruned = evaluateConversationIntegrity(
      clean({
        streamLastSequence: 12,
        minReplaySequence: 11,
        eventsCount: 2,
        eventsMinSequence: 11,
        eventsMaxSequence: 12,
        messagesCount: 8,
        messageCreatedEvents: 1,
        maxReceiptSequence: 12,
        lastReadSequence: 12,
        lastDeliveredSequence: 12,
      }),
    );
    expect(pruned.ok).toBe(true);
    const fullyPruned = evaluateConversationIntegrity(
      clean({
        streamLastSequence: 12,
        minReplaySequence: 13,
        eventsCount: 0,
        eventsMinSequence: null,
        eventsMaxSequence: null,
        messagesCount: 8,
        messageCreatedEvents: 0,
        maxReceiptSequence: null,
        receiptEvents: 0,
        lastReadSequence: 12,
        lastDeliveredSequence: 12,
      }),
    );
    expect(fullyPruned.ok).toBe(true);
    const extraCreated = evaluateConversationIntegrity(
      clean({
        minReplaySequence: 6,
        messagesCount: 3,
        messageCreatedEvents: 4,
        eventsCount: 5,
      }),
    );
    expect(extraCreated.failures).toContain("message_created_event_count_mismatch:3!=4");
  });

  it("uses the replication sequence high-water mark only as an upper bound helper", () => {
    expect(writerChangeHighWaterMark(0, 19063)).toBe(19063);
    expect(writerChangeHighWaterMark(120, 19063)).toBe(19063);
    expect(writerChangeHighWaterMark(0, 0)).toBe(0);
    expect(writerChangeHighWaterMark(Number.NaN, 42)).toBe(42);
  });
});

describe("replica checkpoint evidence (B112)", () => {
  const base = {
    placementEpoch: 8,
    checkpointSourceEpoch: 8,
    checkpointLastChangeId: 100,
    partitionLog: null,
    baseline: null,
    controlAck: null,
    globalSequenceLast: 5000,
  };
  it("proves checkpoints from a partition log window and retention boundary", () => {
    const inWindow = evaluateCheckpointEvidence({
      ...base,
      partitionLog: { minId: 50, maxId: 200, rowCount: 40 },
    });
    expect(inWindow).toMatchObject({
      ok: true,
      evidence: "partition_log_window",
      retentionBoundary: 50,
    });
    const pruned = evaluateCheckpointEvidence({
      ...base,
      checkpointLastChangeId: 49,
      partitionLog: { minId: 50, maxId: 200, rowCount: 40 },
    });
    expect(pruned).toMatchObject({
      ok: true,
      evidence: "partition_log_retention_boundary",
      retentionBoundary: 50,
    });
    const ahead = evaluateCheckpointEvidence({
      ...base,
      checkpointLastChangeId: 201,
      partitionLog: { minId: 50, maxId: 200, rowCount: 40 },
    });
    expect(ahead.ok).toBe(false);
    expect(ahead.failures).toContain(
      "replication_checkpoint_ahead_of_partition_log:201>200",
    );
  });

  it("requires control ack or verified current-epoch baseline when no partition rows remain", () => {
    const ack = evaluateCheckpointEvidence({
      ...base,
      controlAck: { writerEpoch: 8, lastChangeId: 100 },
    });
    expect(ack).toMatchObject({ ok: true, evidence: "control_acknowledged_progress" });
    const behind = evaluateCheckpointEvidence({
      ...base,
      controlAck: { writerEpoch: 8, lastChangeId: 120 },
    });
    expect(behind.failures).toContain("target_checkpoint_behind_control:100<120");
    const baseline = evaluateCheckpointEvidence({
      ...base,
      checkpointLastChangeId: 0,
      baseline: { verified: true, baselineEpoch: 8 },
    });
    expect(baseline).toMatchObject({ ok: true, evidence: "verified_baseline_snapshot" });
    const upperBoundOnly = evaluateCheckpointEvidence(base);
    expect(upperBoundOnly.ok).toBe(false);
    expect(upperBoundOnly.failures).toEqual(["replication_checkpoint_evidence_missing"]);
  });

  it("rejects stale and ahead epochs", () => {
    expect(
      evaluateCheckpointEvidence({ ...base, checkpointSourceEpoch: 7 }).failures,
    ).toContain("replication_checkpoint_stale_epoch:7<8");
    expect(
      evaluateCheckpointEvidence({ ...base, checkpointSourceEpoch: 9 }).failures,
    ).toContain("replication_checkpoint_ahead_of_writer_epoch:9>8");
  });
});

describe("replica conversation safety (B113)", () => {
  const base = {
    placementState: "verified",
    targetPresent: true,
    targetMessages: 5,
    targetLastSequence: 10,
    targetEvents: 10,
    targetMinReplaySequence: 1,
    writerMessages: 5,
    writerLastSequence: 10,
    writerEvents: 10,
  };
  it("passes matching caught-up replicas and flags missing expected replicas", () => {
    expect(evaluateReplicaConversation(base)).toEqual({
      ok: true,
      classification: "safe",
      failures: [],
    });
    const missing = evaluateReplicaConversation({ ...base, targetPresent: false });
    expect(missing.ok).toBe(false);
    expect(missing.classification).toBe("missing");
    expect(missing.failures).toContain("replica_conversation_missing:verified");
  });
  it("distinguishes catching-up from unsafe replicas and compares required ranges", () => {
    const catching = evaluateReplicaConversation({
      ...base,
      placementState: "catching_up",
      targetLastSequence: 8,
      targetMessages: 4,
      targetEvents: 8,
    });
    expect(catching.ok).toBe(false);
    expect(catching.classification).toBe("catching_up");
    expect(catching.failures[0]).toContain("replica_behind_writer");
    const unsafe = evaluateReplicaConversation({
      ...base,
      placementState: "failed",
      targetLastSequence: 8,
      targetMessages: 4,
      targetEvents: 8,
    });
    expect(unsafe.classification).toBe("unsafe");
    expect(unsafe.failures).toContain("replication_state_unsafe:failed");
    const ahead = evaluateReplicaConversation({ ...base, targetLastSequence: 11 });
    expect(ahead.failures[0]).toContain("replica_ahead_of_writer");
    const eventMismatch = evaluateReplicaConversation({ ...base, targetEvents: 9 });
    expect(eventMismatch.failures[0]).toContain("replica_event_count_mismatch");
  });
});
