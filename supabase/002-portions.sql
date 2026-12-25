-- Adds portion sizes. Run once, after schema.sql. Existing entries are kept, with no portion set.
alter table public.entries
  add column amount numeric check (amount > 0 and amount <= 20000),
  add column unit text check (unit in ('g', 'ml', 'serving')),
  add constraint entries_amount_has_unit check ((amount is null) = (unit is null));

-- Stores a device's changes (the newest edit wins), then returns everything newer than `since`.
create or replace function public.sync_entries(changes jsonb, since bigint) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  me uuid := auth.uid();
  last bigint;
begin
  if me is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if jsonb_array_length(changes) > 1000 then raise exception 'too many changes at once'; end if;
  perform pg_advisory_xact_lock(hashtextextended(me::text, 0));  -- one device at a time

  select coalesce(max(e.rev), 0) into last from public.entries e where e.user_id = me;
  insert into public.entries as e (id, user_id, kind, name, amount, unit, calories, fiber, protein, date, time, updated_at, deleted, rev)
  select c.id, me, c.kind, btrim(c.name), c.amount, c.unit, c.calories, c.fiber, c.protein, c.date, c."time", c."updatedAt", c.deleted,
         last + row_number() over ()
  from jsonb_to_recordset(changes) as c(id uuid, kind text, name text, amount numeric, unit text, calories numeric, fiber numeric, protein numeric,
                                        date date, "time" text, "updatedAt" bigint, deleted boolean)
  on conflict (id) do update set kind = excluded.kind, name = excluded.name, amount = excluded.amount, unit = excluded.unit, calories = excluded.calories,
    fiber = excluded.fiber, protein = excluded.protein, date = excluded.date, time = excluded.time,
    updated_at = excluded.updated_at, deleted = excluded.deleted, rev = excluded.rev
  where excluded.updated_at > e.updated_at;

  return jsonb_build_object(
    'userId', me,
    'rev', (select coalesce(max(e.rev), 0) from public.entries e where e.user_id = me),
    'entries', (
      select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'kind', e.kind, 'name', e.name, 'amount', e.amount, 'unit', e.unit, 'calories', e.calories,
        'fiber', e.fiber, 'protein', e.protein, 'date', e.date, 'time', e.time, 'updatedAt', e.updated_at, 'deleted', e.deleted)), '[]')
      from public.entries e
      where e.user_id = me and (e.rev > since or e.id in (select (c ->> 'id')::uuid from jsonb_array_elements(changes) c))));
end $$;
