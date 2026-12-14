-- ─────────────────────────────────────────────────────────────
--  Upgrade: more whiteboard tools (pencil, marker, highlighter, calligraphy,
--  shapes, fill bucket, opacity). Run AFTER add-whiteboard.sql.
--  Paste into Supabase → SQL Editor → Run. Safe to run more than once.
--  Nothing is deleted or changed: existing lines keep tool 'pen'/'eraser',
--  opacity 1 and filled false, so they look exactly the same.
-- ─────────────────────────────────────────────────────────────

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
