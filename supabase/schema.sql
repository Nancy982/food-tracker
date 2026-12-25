-- Food log database. Run once in Supabase: SQL Editor, New query, paste, Run.
create table public.entries (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  kind text not null check (kind in ('food', 'drink')),
  name text not null check (length(btrim(name)) between 1 and 120),
  calories numeric check (calories between 0 and 20000),
  fiber numeric check (fiber between 0 and 20000),      -- grams
  protein numeric check (protein between 0 and 20000),  -- grams
  date date not null,                                   -- the day where you ate it
  time text not null check (time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  updated_at bigint not null check (updated_at > 0),    -- device clock, milliseconds
  deleted boolean not null default false,
  rev bigint not null                                   -- goes up with every change, so devices fetch only what is new
);
create index entries_user_rev on public.entries (user_id, rev);

-- Each account can only ever see and change its own rows. Signed-out visitors get nothing.
alter table public.entries enable row level security;
create policy "own entries: read" on public.entries for select to authenticated using ((select auth.uid()) = user_id);
create policy "own entries: add" on public.entries for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own entries: change" on public.entries for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.entries from public, anon, authenticated;
grant select, insert, update on public.entries to authenticated;

-- Stores a device's changes (the newest edit wins), then returns everything newer than `since`.
create function public.sync_entries(changes jsonb, since bigint) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  me uuid := auth.uid();
  last bigint;
begin
  if me is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if jsonb_array_length(changes) > 1000 then raise exception 'too many changes at once'; end if;
  perform pg_advisory_xact_lock(hashtextextended(me::text, 0));  -- one device at a time

  select coalesce(max(e.rev), 0) into last from public.entries e where e.user_id = me;
  insert into public.entries as e (id, user_id, kind, name, calories, fiber, protein, date, time, updated_at, deleted, rev)
  select c.id, me, c.kind, btrim(c.name), c.calories, c.fiber, c.protein, c.date, c."time", c."updatedAt", c.deleted,
         last + row_number() over ()
  from jsonb_to_recordset(changes) as c(id uuid, kind text, name text, calories numeric, fiber numeric, protein numeric,
                                        date date, "time" text, "updatedAt" bigint, deleted boolean)
  on conflict (id) do update set kind = excluded.kind, name = excluded.name, calories = excluded.calories,
    fiber = excluded.fiber, protein = excluded.protein, date = excluded.date, time = excluded.time,
    updated_at = excluded.updated_at, deleted = excluded.deleted, rev = excluded.rev
  where excluded.updated_at > e.updated_at;

  return jsonb_build_object(
    'userId', me,
    'rev', (select coalesce(max(e.rev), 0) from public.entries e where e.user_id = me),
    'entries', (
      select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'kind', e.kind, 'name', e.name, 'calories', e.calories,
        'fiber', e.fiber, 'protein', e.protein, 'date', e.date, 'time', e.time, 'updatedAt', e.updated_at, 'deleted', e.deleted)), '[]')
      from public.entries e
      where e.user_id = me and (e.rev > since or e.id in (select (c ->> 'id')::uuid from jsonb_array_elements(changes) c))));
end $$;
revoke all on function public.sync_entries (jsonb, bigint) from public, anon;
grant execute on function public.sync_entries (jsonb, bigint) to authenticated;
