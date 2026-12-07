-- ─────────────────────────────────────────────────────────────
--  Upgrade: custom backgrounds (shared, or just for one device).
--  Run AFTER add-bulletin.sql (which creates the private "media" bucket).
--  Paste into Supabase → SQL Editor → New query → Run. Safe to run more than once.
--  (New setups don't need this: schema.sql already includes it.)
-- ─────────────────────────────────────────────────────────────

-- ── Settings shared through the database ─────────────────────
--   'bg:shared'           background for both of you
--   'bg:device:<id>'      one device's own background (overrides the shared one there)
create table if not exists public.app_settings (
  key        text primary key check (key = 'bg:shared' or key ~ '^bg:device:[A-Za-z0-9-]{8,64}$'),
  value      jsonb,
  updated_by text check (char_length(updated_by) <= 40),
  updated_at timestamptz not null default now()
);

create or replace function public.app_settings_touch()
returns trigger language plpgsql set search_path = public as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists app_settings_touch on public.app_settings;
create trigger app_settings_touch before insert or update on public.app_settings
  for each row execute function public.app_settings_touch();

alter table public.app_settings enable row level security;
revoke all on public.app_settings from anon, authenticated;
grant select, insert, update on public.app_settings to authenticated;
drop policy if exists "settings: members can read" on public.app_settings;
drop policy if exists "settings: members can add"  on public.app_settings;
drop policy if exists "settings: members can edit" on public.app_settings;
create policy "settings: members can read" on public.app_settings
  for select to authenticated using ((select public.is_member()));
create policy "settings: members can add"  on public.app_settings
  for insert to authenticated with check ((select public.is_member()));
create policy "settings: members can edit" on public.app_settings
  for update to authenticated using ((select public.is_member())) with check ((select public.is_member()));

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'app_settings'
  ) then
    alter publication supabase_realtime add table public.app_settings;
  end if;
end $$;

-- ── Let the private "media" bucket hold GIFs and short videos too ──
update storage.buckets
set allowed_mime_types = array[
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/wav',
  'video/mp4', 'video/webm', 'video/quicktime']
where id = 'media';
