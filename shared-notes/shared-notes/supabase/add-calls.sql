-- ─────────────────────────────────────────────────────────────
--  Upgrade: voice / video calls and screen sharing.
--  Run AFTER add-whiteboard.sql. Paste into Supabase → SQL Editor → Run.
--  Safe to run more than once. Nothing else changes.
--  (New setups don't need this: schema.sql already includes it.)
--
--  Calls never touch the database: the call itself goes straight between your
--  devices (or through Cloudflare's relay), encrypted. Only the "ringing" and
--  connection set-up messages travel through Supabase, on private channels that
--  only members can listen to or send on. Nothing about a call is stored.
-- ─────────────────────────────────────────────────────────────

-- ── Private live channels: whiteboard ("board:…") and calls ("call:…") ──
alter policy "whiteboard live: members can listen" on realtime.messages
  using ((select public.is_member()) and ((select realtime.topic()) like 'board:%' or (select realtime.topic()) like 'call:%'));
alter policy "whiteboard live: members can send" on realtime.messages
  with check ((select public.is_member()) and ((select realtime.topic()) like 'board:%' or (select realtime.topic()) like 'call:%'));
