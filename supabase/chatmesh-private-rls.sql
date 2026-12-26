-- ChatMesh Supabase Realtime private-channel authorization (Phase 4)
--
-- Apply to every eligible Supabase project. Private Realtime channels require
-- an RLS policy on realtime.messages. ChatMesh never uses public broadcast
-- channels for dating-app data: the browser connects with `private: true` and
-- a short-lived HS256 JWT minted by /api/chatmesh/realtime/token whose
-- `chatmesh_channels` claim lists the opaque channels the user may read.
--
-- Authorization is token-claim based, not channel-name based: knowing a
-- channel name is never sufficient.
--
-- Prerequisites:
--   * Supabase project JWT secret configured as CHAT_SUPABASE_JWT_SECRET on
--     the app server (the Management API does not expose it; copy it from
--     Project Settings -> API -> JWT Settings).
--   * Realtime Authorization enabled for the project (default on new projects;
--     verify under Realtime settings).

alter table realtime.messages enable row level security;

-- Drop old permissive policies that would allow public/topic-guess access.
drop policy if exists "chatmesh_private_read_own_channels" on realtime.messages;
drop policy if exists "chatmesh_private_write_own_channels" on realtime.messages;

-- Users may only read broadcast messages on channels present in the
-- chatmesh_channels array of their signed JWT.
create policy "chatmesh_private_read_own_channels"
on realtime.messages
for select
to authenticated
using (
  realtime.messages.extension in ('broadcast', 'presence')
  and realtime.messages.topic = any (
    coalesce(
      (
        select jsonb_array_elements_text(
          coalesce(
            nullif(current_setting('request.jwt.claims', true), '')::jsonb -> 'chatmesh_channels',
            '[]'::jsonb
          )
        )
      ),
      array[]::text[]
    )
  )
);

-- ChatMesh hints are server-published only. Browser clients never publish.
-- This policy intentionally denies client inserts (no insert policy), so a
-- forged or guessed topic cannot inject events.

comment on policy "chatmesh_private_read_own_channels" on realtime.messages is
  'ChatMesh Phase 4: read only channels listed in the signed chatmesh_channels JWT claim; private chat data must never use public broadcast.';
