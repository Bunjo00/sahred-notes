-- ─────────────────────────────────────────────────────────────
--  Upgrade: voice memos on notes.
--  Run AFTER add-bulletin.sql (which creates the private "media" bucket).
--  Paste into Supabase → SQL Editor → New query → Run. Safe to run more than once.
--  (New setups don't need this: schema.sql already includes it.)
-- ─────────────────────────────────────────────────────────────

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
