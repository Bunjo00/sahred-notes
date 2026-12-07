-- ─────────────────────────────────────────────────────────────
--  Upgrade: bulletin board (sticky notes, photos, plans, moments, voice memos).
--  Paste into Supabase → SQL Editor → New query → Run.
--  Safe to run more than once. Nothing that already exists is changed.
--  (New setups don't need this: schema.sql already includes it.)
-- ─────────────────────────────────────────────────────────────

-- ── Pins ─────────────────────────────────────────────────────
-- "Remove from board" only hides a pin (deleted_at); nothing is deleted for good.
create table if not exists public.pins (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('note', 'photo', 'plan', 'moment', 'voice')),
  title       text not null default '' check (char_length(title) <= 120),
  body        text not null default '' check (char_length(body) <= 4000),
  color       text not null default 'yellow' check (color in ('yellow', 'pink', 'blue', 'green', 'white')),
  event_date  date,
  image_path  text check (char_length(image_path) <= 200),
  audio_path  text check (char_length(audio_path) <= 200),
  audio_secs  real check (audio_secs between 0 and 600),
  x           real not null default 100 check (x between -500 and 3000),
  y           real not null default 100 check (y between -500 and 3000),
  rot         real not null default 0 check (rot between -10 and 10),
  z           integer not null default 0,
  created_by  text check (char_length(created_by) <= 40),
  updated_by  text check (char_length(updated_by) <= 40),
  editor_id   text check (char_length(editor_id) <= 64),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  deleted_by  text check (char_length(deleted_by) <= 40)
);

create or replace function public.pins_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now(); new.updated_at := now(); new.deleted_at := null; new.deleted_by := null;
    return new;
  end if;
  new.id := old.id; new.created_at := old.created_at; new.created_by := old.created_by;
  if (new.title, new.body, new.color, new.event_date, new.image_path, new.audio_path)
     is distinct from (old.title, old.body, old.color, old.event_date, old.image_path, old.audio_path) then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at; new.updated_by := old.updated_by;
  end if;
  if new.deleted_at is not null and old.deleted_at is null then new.deleted_at := now();
  elsif new.deleted_at is not null then new.deleted_at := old.deleted_at;
  else new.deleted_by := null;
  end if;
  return new;
end $$;
drop trigger if exists pins_guard on public.pins;
create trigger pins_guard before insert or update on public.pins
  for each row execute function public.pins_guard();

alter table public.pins enable row level security;
revoke all on public.pins from anon, authenticated;
grant select, insert, update on public.pins to authenticated;
drop policy if exists "pins: members can read" on public.pins;
drop policy if exists "pins: members can add"  on public.pins;
drop policy if exists "pins: members can edit" on public.pins;
create policy "pins: members can read" on public.pins
  for select to authenticated using ((select public.is_member()));
create policy "pins: members can add"  on public.pins
  for insert to authenticated with check ((select public.is_member()));
create policy "pins: members can edit" on public.pins
  for update to authenticated using ((select public.is_member())) with check ((select public.is_member()));

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'pins'
  ) then
    alter publication supabase_realtime add table public.pins;
  end if;
end $$;

-- ── Photos and voice memos (private) ─────────────────────────
-- One private bucket, "media": only members can upload or play/view. Files
-- can't be overwritten or deleted through the app.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('media', 'media', false, 26214400, array[
  'image/jpeg', 'image/png', 'image/webp',
  'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/wav'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "media: members can view"   on storage.objects;
drop policy if exists "media: members can upload" on storage.objects;
create policy "media: members can view" on storage.objects
  for select to authenticated using (bucket_id = 'media' and (select public.is_member()));
create policy "media: members can upload" on storage.objects
  for insert to authenticated with check (bucket_id = 'media' and (select public.is_member()));
