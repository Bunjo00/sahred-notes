-- ─────────────────────────────────────────────────────────────
--  Upgrade: note history, a sturdier keep-alive, faster permission checks.
--  Paste into Supabase → SQL Editor → New query → Run.
--  Safe to run more than once. Notes, folders, password and members stay as they are.
--  (New setups don't need this: schema.sql already includes it.)
-- ─────────────────────────────────────────────────────────────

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
