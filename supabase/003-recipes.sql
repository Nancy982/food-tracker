-- Adds recipes. Run once, after 002-portions.sql. Food entries are not touched.
create table public.recipes (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 120),
  makes numeric not null check (makes > 0 and makes <= 1000),               -- servings in the recipe as written
  serving_name text not null check (length(btrim(serving_name)) between 1 and 40),
  serving_grams numeric check (serving_grams > 0 and serving_grams <= 20000),
  calories numeric check (calories between 0 and 20000),                    -- these three are for one serving
  fiber numeric check (fiber between 0 and 20000),
  protein numeric check (protein between 0 and 20000),
  ingredients text not null check (length(ingredients) <= 20000),           -- one per line
  steps text not null check (length(steps) <= 20000),
  notes text not null check (length(notes) <= 20000),
  updated_at bigint not null check (updated_at > 0),
  deleted boolean not null default false,
  rev bigint not null
);
create index recipes_user_rev on public.recipes (user_id, rev);

alter table public.recipes enable row level security;
create policy "own recipes: read" on public.recipes for select to authenticated using ((select auth.uid()) = user_id);
create policy "own recipes: add" on public.recipes for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own recipes: change" on public.recipes for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.recipes from public, anon, authenticated;
grant select, insert, update on public.recipes to authenticated;

-- Works like sync_entries: the newest edit wins, then everything newer than `since` comes back.
create function public.sync_recipes(changes jsonb, since bigint) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  me uuid := auth.uid();
  last bigint;
begin
  if me is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if jsonb_array_length(changes) > 1000 then raise exception 'too many changes at once'; end if;
  perform pg_advisory_xact_lock(hashtextextended(me::text, 1));

  select coalesce(max(r.rev), 0) into last from public.recipes r where r.user_id = me;
  insert into public.recipes as r (id, user_id, name, makes, serving_name, serving_grams, calories, fiber, protein,
                                   ingredients, steps, notes, updated_at, deleted, rev)
  select c.id, me, btrim(c.name), c.makes, btrim(c."servingName"), c."servingGrams", c.calories, c.fiber, c.protein,
         c.ingredients, c.steps, c.notes, c."updatedAt", c.deleted, last + row_number() over ()
  from jsonb_to_recordset(changes) as c(id uuid, name text, makes numeric, "servingName" text, "servingGrams" numeric,
    calories numeric, fiber numeric, protein numeric, ingredients text, steps text, notes text, "updatedAt" bigint, deleted boolean)
  on conflict (id) do update set name = excluded.name, makes = excluded.makes, serving_name = excluded.serving_name,
    serving_grams = excluded.serving_grams, calories = excluded.calories, fiber = excluded.fiber, protein = excluded.protein,
    ingredients = excluded.ingredients, steps = excluded.steps, notes = excluded.notes,
    updated_at = excluded.updated_at, deleted = excluded.deleted, rev = excluded.rev
  where excluded.updated_at > r.updated_at;

  return jsonb_build_object(
    'userId', me,
    'rev', (select coalesce(max(r.rev), 0) from public.recipes r where r.user_id = me),
    'entries', (
      select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'makes', r.makes, 'servingName', r.serving_name,
        'servingGrams', r.serving_grams, 'calories', r.calories, 'fiber', r.fiber, 'protein', r.protein,
        'ingredients', r.ingredients, 'steps', r.steps, 'notes', r.notes, 'updatedAt', r.updated_at, 'deleted', r.deleted)), '[]')
      from public.recipes r
      where r.user_id = me and (r.rev > since or r.id in (select (c ->> 'id')::uuid from jsonb_array_elements(changes) c))));
end $$;
revoke all on function public.sync_recipes (jsonb, bigint) from public, anon;
grant execute on function public.sync_recipes (jsonb, bigint) to authenticated;
