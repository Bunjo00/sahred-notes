-- ─────────────────────────────────────────────────────────────
--  Shared Notes: database setup
--  Paste ALL of this into Supabase → SQL Editor → New query → Run.
--  Safe to run again (e.g. after updating the app).
--
--  Then set your group password with ONE more query:
--      select set_group_password('pick a long pass phrase');
-- ─────────────────────────────────────────────────────────────

create extension if not exists pgcrypto with schema extensions;

-- ── Notes ────────────────────────────────────────────────────
create table if not exists public.notes (
  id          uuid primary key default gen_random_uuid(),
  title       text not null default '' check (char_length(title) <= 200),
  body        text not null default '' check (char_length(body) <= 100000),
  pinned      boolean not null default false,
  updated_by  text not null default 'Someone' check (char_length(updated_by) <= 40),
  editor_id   text check (char_length(editor_id) <= 64),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
alter table public.notes add column if not exists deleted_at timestamptz;
alter table public.notes add column if not exists deleted_by text check (char_length(deleted_by) <= 40);

-- ── Folders ──────────────────────────────────────────────────
-- Deleting a folder never deletes notes: they just become "unfiled".
create table if not exists public.folders (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(btrim(name)) between 1 and 60),
  created_at timestamptz not null default now()
);
alter table public.notes add column if not exists folder_id uuid
  references public.folders (id) on delete set null;
create index if not exists notes_folder_id on public.notes (folder_id);

-- The server owns the timestamps:
--  • "last edited" only changes when the text changes (pinning/trashing don't count)
--  • "deleted at" is set by the server when a note goes to trash
create or replace function public.notes_touch()
returns trigger language plpgsql as $$
begin
  if new.title is distinct from old.title or new.body is distinct from old.body then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
    new.updated_by := old.updated_by;
    new.editor_id  := old.editor_id;
  end if;
  if new.deleted_at is not null and old.deleted_at is null then
    new.deleted_at := now();
  elsif new.deleted_at is not null then
    new.deleted_at := old.deleted_at;
  end if;
  if new.deleted_at is null then new.deleted_by := null; end if;
  new.created_at := old.created_at;
  return new;
end $$;

drop trigger if exists notes_touch on public.notes;
create trigger notes_touch before update on public.notes
  for each row execute function public.notes_touch();

create or replace function public.notes_before_insert()
returns trigger language plpgsql as $$
begin
  new.created_at := now(); new.updated_at := now();
  new.deleted_at := null;  new.deleted_by := null;
  return new;
end $$;

drop trigger if exists notes_before_insert on public.notes;
create trigger notes_before_insert before insert on public.notes
  for each row execute function public.notes_before_insert();

-- ── Group password + members ─────────────────────────────────
-- Each device signs in anonymously (no account, no email). Entering the right
-- group password once adds that device to "members". Only members can see or
-- change notes. Nobody can read these tables through the API.
create table if not exists public.group_settings (
  id            int primary key default 1 check (id = 1),
  password_hash text not null
);
create table if not exists public.members (
  user_id   uuid primary key references auth.users (id) on delete cascade,
  joined_at timestamptz not null default now()
);
create table if not exists public.join_attempts (
  id      bigserial primary key,
  user_id uuid not null,
  at      timestamptz not null default now()
);
create index if not exists join_attempts_user_at on public.join_attempts (user_id, at);

alter table public.group_settings enable row level security;
alter table public.members        enable row level security;
alter table public.join_attempts  enable row level security;
revoke all on public.group_settings, public.members, public.join_attempts from anon, authenticated;

create or replace function public.is_member()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.members where user_id = auth.uid());
$$;

create or replace function public.join_group(p_password text)
returns boolean language plpgsql security definer set search_path = public, extensions as $$
declare
  uid uuid := auth.uid();
  h   text;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if exists (select 1 from public.members where user_id = uid) then return true; end if;

  -- At most 5 wrong tries per device every 10 minutes.
  if (select count(*) from public.join_attempts
      where user_id = uid and at > now() - interval '10 minutes') >= 5 then
    raise exception 'Too many wrong tries. Wait 10 minutes and try again.';
  end if;

  select password_hash into h from public.group_settings where id = 1;
  if h is null then raise exception 'No group password has been set yet (see README).'; end if;

  if crypt(coalesce(p_password, ''), h) <> h then
    insert into public.join_attempts (user_id) values (uid);
    return false;
  end if;

  insert into public.members (user_id) values (uid) on conflict do nothing;
  delete from public.join_attempts where user_id = uid;
  return true;
end $$;

-- Run from the SQL Editor only. Changing it does NOT kick people out; to make
-- everyone re-enter the new password, also run:  delete from public.members;
create or replace function public.set_group_password(p_password text)
returns void language plpgsql security definer set search_path = public, extensions as $$
begin
  if char_length(coalesce(p_password, '')) < 8 then
    raise exception 'Use at least 8 characters (a few random words is best).';
  end if;
  insert into public.group_settings (id, password_hash)
  values (1, crypt(p_password, gen_salt('bf', 10)))
  on conflict (id) do update set password_hash = excluded.password_hash;
end $$;

-- Trash older than 30 days is removed for good. Called by the app on load.
create or replace function public.purge_old_trash()
returns integer language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  if not public.is_member() then return 0; end if;
  delete from public.notes where deleted_at < now() - interval '30 days';
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.is_member()               from public, anon;
revoke all on function public.join_group(text)          from public, anon;
revoke all on function public.set_group_password(text)  from public, anon, authenticated;
revoke all on function public.purge_old_trash()         from public, anon;
grant execute on function public.is_member()       to authenticated;
grant execute on function public.join_group(text)  to authenticated;
grant execute on function public.purge_old_trash() to authenticated;

-- ── Who can do what with notes ───────────────────────────────
-- Members: read, add, edit, move to trash, restore.
-- Nobody (members included) can permanently delete through the API.
alter table public.notes enable row level security;

drop policy if exists "notes: anyone can read"     on public.notes;
drop policy if exists "notes: anyone can add"      on public.notes;
drop policy if exists "notes: anyone can edit"     on public.notes;
drop policy if exists "notes: anyone can delete"   on public.notes;
drop policy if exists "notes: members can read"    on public.notes;
drop policy if exists "notes: members can add"     on public.notes;
drop policy if exists "notes: members can edit"    on public.notes;

revoke all on public.notes from anon;
revoke delete, truncate on public.notes from authenticated;
grant select, insert, update on public.notes to authenticated;

create policy "notes: members can read" on public.notes
  for select to authenticated using (public.is_member());
create policy "notes: members can add"  on public.notes
  for insert to authenticated with check (public.is_member());
create policy "notes: members can edit" on public.notes
  for update to authenticated using (public.is_member()) with check (public.is_member());

-- Folders: members can see, add, rename and delete them.
alter table public.folders enable row level security;
revoke all on public.folders from anon;
grant select, insert, update, delete on public.folders to authenticated;

drop policy if exists "folders: members can read"   on public.folders;
drop policy if exists "folders: members can add"    on public.folders;
drop policy if exists "folders: members can rename" on public.folders;
drop policy if exists "folders: members can delete" on public.folders;
create policy "folders: members can read"   on public.folders
  for select to authenticated using (public.is_member());
create policy "folders: members can add"    on public.folders
  for insert to authenticated with check (public.is_member());
create policy "folders: members can rename" on public.folders
  for update to authenticated using (public.is_member()) with check (public.is_member());
create policy "folders: members can delete" on public.folders
  for delete to authenticated using (public.is_member());

-- ── Live updates ─────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['notes', 'folders'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- (Below: note history, keep-alive, faster checks. Same as add-history.sql.)
-- ── Note history ─────────────────────────────────────────────
-- Earlier versions of each note, saved automatically by the database.
-- A version is kept when:
--   • the last saved version is more than 10 minutes old, or
--   • someone else starts editing, or
--   • a lot of text disappears at once (e.g. a note gets emptied).
-- Up to 100 versions are kept per note; they're removed with the note.
create table if not exists public.note_versions (
  id        bigserial primary key,
  note_id   uuid not null references public.notes (id) on delete cascade,
  title     text not null,
  body      text not null,
  edited_by text,
  edited_at timestamptz not null,
  saved_at  timestamptz not null default now()
);
create index if not exists note_versions_note on public.note_versions (note_id, saved_at desc);

create or replace function public.notes_snapshot()
returns trigger language plpgsql security definer set search_path = public as $$
declare last_at timestamptz;
begin
  if new.title is not distinct from old.title and new.body is not distinct from old.body then return new; end if;
  if old.title = '' and old.body = '' then return new; end if;

  select max(saved_at) into last_at from public.note_versions where note_id = old.id;
  if last_at is null
     or last_at < now() - interval '10 minutes'
     or new.editor_id is distinct from old.editor_id
     or char_length(new.body) < char_length(old.body) / 2 then
    insert into public.note_versions (note_id, title, body, edited_by, edited_at)
    values (old.id, old.title, old.body, old.updated_by, old.updated_at);

    delete from public.note_versions
    where note_id = old.id and id not in (
      select id from public.note_versions where note_id = old.id order by saved_at desc limit 100);
  end if;
  return new;
end $$;

drop trigger if exists notes_snapshot on public.notes;
create trigger notes_snapshot after update on public.notes
  for each row execute function public.notes_snapshot();
revoke all on function public.notes_snapshot() from public, anon, authenticated;

-- Members can read history. Nobody can change it through the API: restoring
-- a version just saves its text into the note (which itself is kept as a version).
alter table public.note_versions enable row level security;
revoke all on public.note_versions from anon, authenticated;
grant select on public.note_versions to authenticated;
drop policy if exists "versions: members can read" on public.note_versions;
create policy "versions: members can read" on public.note_versions
  for select to authenticated using ((select public.is_member()));

-- ── Keep-alive that counts as real use ───────────────────────
-- Writes a timestamp so Supabase sees genuine database activity.
create table if not exists public.heartbeat (
  id int primary key default 1 check (id = 1),
  at timestamptz not null default now()
);
alter table public.heartbeat enable row level security;
revoke all on public.heartbeat from anon, authenticated;

drop function if exists public.keep_alive();
create function public.keep_alive()
returns integer language plpgsql security definer set search_path = public as $$
begin
  insert into public.heartbeat (id, at) values (1, now())
  on conflict (id) do update set at = excluded.at;
  return 1;
end $$;
revoke all on function public.keep_alive() from public;
grant execute on function public.keep_alive() to anon, authenticated;

-- ── Faster permission checks ─────────────────────────────────
-- "(select is_member())" is checked once per request instead of once per note.
alter policy "notes: members can read"      on public.notes   using ((select public.is_member()));
alter policy "notes: members can add"       on public.notes   with check ((select public.is_member()));
alter policy "notes: members can edit"      on public.notes   using ((select public.is_member())) with check ((select public.is_member()));
alter policy "folders: members can read"    on public.folders using ((select public.is_member()));
alter policy "folders: members can add"     on public.folders with check ((select public.is_member()));
alter policy "folders: members can rename"  on public.folders using ((select public.is_member())) with check ((select public.is_member()));
alter policy "folders: members can delete"  on public.folders using ((select public.is_member()));

-- ── Tidy-ups flagged by Supabase's security check ────────────
alter function public.notes_touch()         set search_path = public;
alter function public.notes_before_insert() set search_path = public;
do $$ begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end $$;

-- (Below: shared whiteboard. Same as add-whiteboard.sql.)
-- ── Boards and the lines drawn on them ───────────────────────
-- Nothing can be permanently deleted through the app or the API:
--  • "Delete board" hides the board (deleted_at).
--  • "Undo" and "Clear" hide lines (hidden_at); "Undo" after "Clear" brings them back.
create table if not exists public.boards (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(btrim(name)) between 1 and 60),
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists public.board_strokes (
  id           uuid primary key default gen_random_uuid(),
  seq          bigserial,
  board_id     uuid not null references public.boards (id) on delete cascade,
  tool         text not null default 'pen' check (tool in ('pen', 'eraser')),
  color        text not null check (color ~ '^#[0-9a-fA-F]{6}$'),
  size         smallint not null check (size between 1 and 120),
  points       jsonb not null check (jsonb_typeof(points) = 'array' and jsonb_array_length(points) between 2 and 20000),
  author       text check (char_length(author) <= 40),
  editor_id    text check (char_length(editor_id) <= 64),
  created_at   timestamptz not null default now(),
  hidden_at    timestamptz,
  hidden_batch uuid
);
create index if not exists board_strokes_board on public.board_strokes (board_id, seq);

-- A line can only be hidden or brought back; its drawing never changes.
create or replace function public.board_strokes_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now(); new.hidden_at := null; new.hidden_batch := null;
    return new;
  end if;
  new.id := old.id; new.seq := old.seq; new.board_id := old.board_id; new.tool := old.tool;
  new.color := old.color; new.size := old.size; new.points := old.points;
  new.author := old.author; new.editor_id := old.editor_id; new.created_at := old.created_at;
  if new.hidden_at is not null and old.hidden_at is null then new.hidden_at := now();
  elsif new.hidden_at is not null then new.hidden_at := old.hidden_at;
  else new.hidden_batch := null;
  end if;
  return new;
end $$;
drop trigger if exists board_strokes_guard on public.board_strokes;
create trigger board_strokes_guard before insert or update on public.board_strokes
  for each row execute function public.board_strokes_guard();

create or replace function public.boards_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then new.created_at := now(); new.deleted_at := null; return new; end if;
  new.id := old.id; new.created_at := old.created_at;
  if new.deleted_at is not null and old.deleted_at is null then new.deleted_at := now();
  elsif new.deleted_at is not null then new.deleted_at := old.deleted_at;
  end if;
  return new;
end $$;
drop trigger if exists boards_guard on public.boards;
create trigger boards_guard before insert or update on public.boards
  for each row execute function public.boards_guard();

-- Members: see, add, rename/hide. Nobody can delete.
alter table public.boards        enable row level security;
alter table public.board_strokes enable row level security;
revoke all on public.boards, public.board_strokes from anon, authenticated;
grant select, insert, update on public.boards, public.board_strokes to authenticated;
grant usage, select on sequence public.board_strokes_seq_seq to authenticated;

drop policy if exists "boards: members can read"   on public.boards;
drop policy if exists "boards: members can add"    on public.boards;
drop policy if exists "boards: members can edit"   on public.boards;
create policy "boards: members can read" on public.boards
  for select to authenticated using ((select public.is_member()));
create policy "boards: members can add"  on public.boards
  for insert to authenticated with check ((select public.is_member()));
create policy "boards: members can edit" on public.boards
  for update to authenticated using ((select public.is_member())) with check ((select public.is_member()));

drop policy if exists "strokes: members can read" on public.board_strokes;
drop policy if exists "strokes: members can add"  on public.board_strokes;
drop policy if exists "strokes: members can hide" on public.board_strokes;
create policy "strokes: members can read" on public.board_strokes
  for select to authenticated using ((select public.is_member()));
create policy "strokes: members can add"  on public.board_strokes
  for insert to authenticated with check ((select public.is_member()));
create policy "strokes: members can hide" on public.board_strokes
  for update to authenticated using ((select public.is_member())) with check ((select public.is_member()));

-- ── Live updates ─────────────────────────────────────────────
-- Saved lines arrive through the normal change feed…
do $$
declare t text;
begin
  foreach t in array array['boards', 'board_strokes'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- …and lines still being drawn ("board:<id>") and call set-up messages ("call:…")
-- travel on private channels that only members can listen to or send on.
drop policy if exists "whiteboard live: members can listen" on realtime.messages;
drop policy if exists "whiteboard live: members can send"   on realtime.messages;
create policy "whiteboard live: members can listen" on realtime.messages
  for select to authenticated
  using ((select public.is_member()) and ((select realtime.topic()) like 'board:%' or (select realtime.topic()) like 'call:%'));
create policy "whiteboard live: members can send" on realtime.messages
  for insert to authenticated
  with check ((select public.is_member()) and ((select realtime.topic()) like 'board:%' or (select realtime.topic()) like 'call:%'));

-- (Below: bulletin board. Same as add-bulletin.sql.)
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

-- (Below: voice memos on notes. Same as add-voice-notes.sql.)
-- ── Voice memos on notes ─────────────────────────────────────
-- "Remove" only hides a memo (deleted_at); the recording itself is kept.
create table if not exists public.note_media (
  id          uuid primary key default gen_random_uuid(),
  note_id     uuid not null references public.notes (id) on delete cascade,
  kind        text not null default 'voice' check (kind in ('voice')),
  path        text not null check (char_length(path) <= 200),
  secs        real check (secs between 0 and 600),
  created_by  text check (char_length(created_by) <= 40),
  editor_id   text check (char_length(editor_id) <= 64),
  created_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  deleted_by  text check (char_length(deleted_by) <= 40)
);
create index if not exists note_media_note on public.note_media (note_id, created_at);

-- Only "remove" / "bring back" can change a memo.
create or replace function public.note_media_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then new.created_at := now(); new.deleted_at := null; new.deleted_by := null; return new; end if;
  new.id := old.id; new.note_id := old.note_id; new.kind := old.kind; new.path := old.path; new.secs := old.secs;
  new.created_by := old.created_by; new.editor_id := old.editor_id; new.created_at := old.created_at;
  if new.deleted_at is not null and old.deleted_at is null then new.deleted_at := now();
  elsif new.deleted_at is not null then new.deleted_at := old.deleted_at;
  else new.deleted_by := null;
  end if;
  return new;
end $$;
drop trigger if exists note_media_guard on public.note_media;
create trigger note_media_guard before insert or update on public.note_media
  for each row execute function public.note_media_guard();

alter table public.note_media enable row level security;
revoke all on public.note_media from anon, authenticated;
grant select, insert, update on public.note_media to authenticated;
drop policy if exists "note media: members can read" on public.note_media;
drop policy if exists "note media: members can add"  on public.note_media;
drop policy if exists "note media: members can edit" on public.note_media;
create policy "note media: members can read" on public.note_media
  for select to authenticated using ((select public.is_member()));
create policy "note media: members can add"  on public.note_media
  for insert to authenticated with check ((select public.is_member()));
create policy "note media: members can edit" on public.note_media
  for update to authenticated using ((select public.is_member())) with check ((select public.is_member()));

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'note_media'
  ) then
    alter publication supabase_realtime add table public.note_media;
  end if;
end $$;

-- (Below: custom backgrounds. Same as add-backgrounds.sql.)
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

-- (Below: more whiteboard tools. Same as add-whiteboard-tools.sql.)
-- New optional settings per line (existing lines get the defaults)
alter table public.board_strokes add column if not exists opacity real not null default 1;
alter table public.board_strokes add column if not exists filled  boolean not null default false;

-- Allowed tools: the old two plus the new ones
alter table public.board_strokes drop constraint if exists board_strokes_tool_check;
alter table public.board_strokes add constraint board_strokes_tool_check check (tool in (
  'pen', 'eraser', 'pencil', 'marker', 'highlighter', 'calligraphy',
  'line', 'arrow', 'rect', 'ellipse', 'fill'));

alter table public.board_strokes drop constraint if exists board_strokes_opacity_check;
alter table public.board_strokes add constraint board_strokes_opacity_check check (opacity between 0.05 and 1);

-- Fill-bucket areas need more numbers than a line does
alter table public.board_strokes drop constraint if exists board_strokes_points_check;
alter table public.board_strokes add constraint board_strokes_points_check
  check (jsonb_typeof(points) = 'array' and jsonb_array_length(points) between 2 and 80000);

-- A line can still only be hidden or brought back; its drawing never changes.
create or replace function public.board_strokes_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now(); new.hidden_at := null; new.hidden_batch := null;
    return new;
  end if;
  new.id := old.id; new.seq := old.seq; new.board_id := old.board_id; new.tool := old.tool;
  new.color := old.color; new.size := old.size; new.points := old.points;
  new.opacity := old.opacity; new.filled := old.filled;
  new.author := old.author; new.editor_id := old.editor_id; new.created_at := old.created_at;
  if new.hidden_at is not null and old.hidden_at is null then new.hidden_at := now();
  elsif new.hidden_at is not null then new.hidden_at := old.hidden_at;
  else new.hidden_batch := null;
  end if;
  return new;
end $$;
