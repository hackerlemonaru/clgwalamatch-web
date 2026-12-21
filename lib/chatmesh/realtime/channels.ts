import { createHmac } from "node:crypto";

/**
 * Opaque channel names derived with HMAC so a channel name reveals nothing
 * about a conversation or user id.
 *
 * Phase 4b allocation design (Task 3): one personal notification channel per
 * user carries all application-wide events (new messages, delivered, seen,
 * edit/delete, inbox updates, incoming calls, match notifications, sync
 * hints). No channel is opened for offline users and no dedicated channel is
 * created per conversation unless a caller explicitly asks for one.
 */

function channelSecret(): string {
  const key =
    process.env.CHAT_CHANNEL_SECRET ??
    process.env.BETTER_AUTH_SECRET ??
    (process.env.NODE_ENV === "production"
      ? undefined
      : "chatmesh-local-dev-channel-secret");
  if (!key) throw new Error("CHAT_CHANNEL_SECRET is not configured");
  return key;
}

export function channelDigest(value: string): string {
  return createHmac("sha256", channelSecret()).update(value).digest("hex").slice(0, 32);
}

export function conversationChannel(conversationId: string): string {
  return `chatmesh:conv:${channelDigest(`conv:${conversationId}`)}`;
}

export function userChannel(userId: string): string {
  return `chatmesh:user:${channelDigest(`user:${userId}`)}`;
}

/**
 * Channel names for one user. The default (and only path used by bootstrap,
 * token, session and dispatch) is the single personal channel. A conversation
 * channel is returned only when `includeConversation` is explicitly true.
 */
export function channelsFor(input: {
  userId: string;
  conversationId?: string | null;
  includeConversation?: boolean;
}): string[] {
  const channels = [userChannel(input.userId)];
  if (input.includeConversation && input.conversationId) {
    channels.push(conversationChannel(input.conversationId));
  }
  return channels;
}
