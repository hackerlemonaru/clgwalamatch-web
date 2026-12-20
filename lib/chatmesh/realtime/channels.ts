import { createHmac } from "node:crypto";

/**
 * Opaque channel names derived with HMAC so a channel name reveals nothing
 * about a conversation or user id. The server hands the derived name to an
 * authorized member only; the Ably token capability and the laptop gateway
 * token are scoped to exactly those channels.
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

/** Channel names for a member's own notifications plus one conversation. */
export function channelsFor(input: {
  userId: string;
  conversationId?: string | null;
}): string[] {
  const channels = [userChannel(input.userId)];
  if (input.conversationId) channels.push(conversationChannel(input.conversationId));
  return channels;
}
