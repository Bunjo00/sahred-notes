-- ─────────────────────────────────────────────────────────────
--  Upgrade: shared whiteboard.
--  Paste into Supabase → SQL Editor → New query → Run.
--  Safe to run more than once. Notes, folders, password and members stay as they are.
--  (New setups don't need this: schema.sql already includes it.)
-- ─────────────────────────────────────────────────────────────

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

-- …and lines still being drawn travel on a private channel ("board:<id>")
-- that only members can listen to or send on.
drop policy if exists "whiteboard live: members can listen" on realtime.messages;
drop policy if exists "whiteboard live: members can send"   on realtime.messages;
create policy "whiteboard live: members can listen" on realtime.messages
  for select to authenticated
  using ((select public.is_member()) and (select realtime.topic()) like 'board:%');
create policy "whiteboard live: members can send" on realtime.messages
  for insert to authenticated
  with check ((select public.is_member()) and (select realtime.topic()) like 'board:%');
