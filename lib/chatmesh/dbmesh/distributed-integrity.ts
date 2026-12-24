/** Pure continuity checks used by the distributed DatabaseMesh integrity script. */
export type ConversationCheckInput = {
  conversationId: string;
  streamPresent: boolean;
  streamLastSequence: number | null;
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
  orphanCreatedEvents: number;
};

export type ConversationCheckResult = {
  ok: boolean;
  failures: string[];
};

/**
 * B75 safe log retention deletes acknowledged replication_changes rows. The
 * surviving max(id) can therefore be 0 or below a target checkpoint even when
 * that checkpoint is valid. The sequence last_value is the highest id ever
 * issued, so it is the safe high-water mark for checkpoint bounds.
 */
export function writerChangeHighWaterMark(
  maxRemainingId: number,
  sequenceLastValue: number,
): number {
  const remaining = Number.isFinite(maxRemainingId) ? Math.max(0, maxRemainingId) : 0;
  const issued = Number.isFinite(sequenceLastValue) ? Math.max(0, sequenceLastValue) : 0;
  return Math.max(remaining, issued);
}

export function evaluateConversationIntegrity(
  input: ConversationCheckInput,
): ConversationCheckResult {
  const failures: string[] = [];
  const last = input.streamLastSequence ?? 0;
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
  if (input.messagesCount !== input.messageCreatedEvents) {
    failures.push(
      `message_created_event_count_mismatch:${input.messagesCount}!=${input.messageCreatedEvents}`,
    );
  }
  if ((input.eventsMaxSequence ?? 0) > last) {
    failures.push(
      `stream_last_sequence_behind_events:${last}<${input.eventsMaxSequence}`,
    );
  }
  if (last > 0 && input.eventsCount === 0)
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
