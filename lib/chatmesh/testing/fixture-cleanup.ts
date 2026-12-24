import postgres from "postgres";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DisposableConversationCleanup = {
  matchId: string;
  outboxEvents: number;
  messageEvents: number;
  messages: number;
  inboxRows: number;
  streamRows: number;
  matches: number;
};

/**
 * B111/B115 disposable fixture cleanup.
 *
 * Deletes every row owned by one disposable conversation inside a single
 * transaction. If any delete fails, PostgreSQL rolls the whole cleanup back,
 * so a fixture reset can never leave messages deleted while their
 * message.created events (or the reverse) remain. Production code must use
 * the application tombstone path (`deleteMessage`) instead of this helper.
 */
export async function resetDisposableConversation(
  databaseUrl: string,
  matchId: string,
): Promise<DisposableConversationCleanup> {
  if (!UUID_RE.test(matchId)) {
    throw new Error("resetDisposableConversation requires a UUID match id");
  }
  const target = new URL(databaseUrl);
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(target.hostname)) {
    throw new Error("resetDisposableConversation refuses a non-loopback database");
  }
  const client = postgres(databaseUrl, { max: 1 });
  try {
    return await client.begin(async (tx) => {
      const outbox = await tx`
        delete from outbox_events
        where conversation_id = ${matchId}::uuid
           or payload->>'conversationId' = ${matchId}
        returning id
      `;
      const events = await tx`
        delete from message_events
        where conversation_id = ${matchId}::uuid
        returning event_id
      `;
      const msgs = await tx`
        delete from messages
        where match_id = ${matchId}::uuid
        returning id
      `;
      const inbox = await tx`
        delete from conversation_inbox
        where match_id = ${matchId}::uuid
        returning match_id
      `;
      const streams = await tx`
        delete from conversation_streams
        where conversation_id = ${matchId}::uuid
        returning conversation_id
      `;
      const match = await tx`
        delete from matches
        where id = ${matchId}::uuid
        returning id
      `;
      return {
        matchId,
        outboxEvents: outbox.length,
        messageEvents: events.length,
        messages: msgs.length,
        inboxRows: inbox.length,
        streamRows: streams.length,
        matches: match.length,
      };
    });
  } finally {
    await client.end({ timeout: 3 }).catch(() => undefined);
  }
}
