import { describe, expect, it } from "vitest";
import {
  evaluateConversationIntegrity,
  writerChangeHighWaterMark,
  type ConversationCheckInput,
} from "./distributed-integrity";

function clean(overrides: Partial<ConversationCheckInput> = {}): ConversationCheckInput {
  return {
    conversationId: "11111111-1111-4111-8111-111111111111",
    streamPresent: true,
    streamLastSequence: 5,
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
    ...overrides,
  };
}

describe("distributed integrity conversation checks (B97)", () => {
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

  it("uses the replication sequence high-water mark after log retention pruning", () => {
    expect(writerChangeHighWaterMark(0, 19063)).toBe(19063);
    expect(writerChangeHighWaterMark(120, 19063)).toBe(19063);
    expect(writerChangeHighWaterMark(0, 0)).toBe(0);
    expect(writerChangeHighWaterMark(Number.NaN, 42)).toBe(42);
  });
});
