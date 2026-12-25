\set ON_ERROR_STOP on
\set me '11111111-1111-4111-8111-111111111111'
\set other '22222222-2222-4222-8222-222222222222'
create function pg_temp.ok(pass boolean, what text) returns void language plpgsql as $$
begin if pass is not true then raise exception 'FAILED: %', what; end if; raise notice 'ok: %', what; end $$;
create function pg_temp.refused(cmd text, what text) returns void language plpgsql as $$
begin
  begin execute cmd; exception when others then raise notice 'ok: % (%)', what, sqlerrm; return; end;
  raise exception 'FAILED, was allowed: %', what;
end $$;
create function pg_temp.entry(changes jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_array('{"id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","kind":"food","name":"Oats","amount":180.5,"unit":"g","calories":300,"fiber":8.5,"protein":null,"date":"2026-01-31","time":"08:05","updatedAt":100,"deleted":false}'::jsonb || changes) $$;

begin;
set local role authenticated; set local "request.jwt.claim.sub" = :'me';
select pg_temp.ok((public.sync_entries(pg_temp.entry(), 0) -> 'entries') = pg_temp.entry(), 'an entry comes back exactly as sent');
select pg_temp.ok(jsonb_array_length(public.sync_entries('[]', 1) -> 'entries') = 0, 'nothing new means nothing sent');
select pg_temp.ok(public.sync_entries(pg_temp.entry('{"name":"New","updatedAt":200}'), 1) #>> '{entries,0,name}' = 'New', 'a newer edit wins');
select pg_temp.ok(public.sync_entries(pg_temp.entry('{"name":"Old","updatedAt":150}'), 99) #>> '{entries,0,name}' = 'New', 'an older edit loses and is corrected');
select pg_temp.refused(format('select public.sync_entries(%L, 0)', pg_temp.entry(x)), 'bad value ' || x::text)
  from unnest(array['{"calories":-1}','{"date":"2026-02-30"}','{"time":"24:00"}','{"name":"  "}','{"kind":"x"}','{"amount":0}','{"unit":"cups"}','{"unit":null}']::jsonb[]) x;
select pg_temp.refused('delete from public.entries', 'rows cannot be hard-deleted');

create temp table r as select '[{"id":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","name":"Pancakes","makes":8,"servingName":"pancake","servingGrams":60,"calories":110,"fiber":1,"protein":null,"ingredients":"200 g flour","steps":"Mix.","notes":"","updatedAt":100,"deleted":false}]'::jsonb as j;
select pg_temp.ok((public.sync_recipes((select j from r), 0) -> 'entries') = (select j from r), 'a recipe comes back exactly as sent');
select pg_temp.refused($q$select public.sync_recipes((select jsonb_set(j, '{0,makes}', '0') from r), 0)$q$, 'a recipe cannot make 0');
grant select on r to anon;

set local "request.jwt.claim.sub" = :'other';
select pg_temp.ok((select count(*) from public.recipes) = 0, 'another account sees no recipes');
select pg_temp.refused($q$select public.sync_recipes((select jsonb_set(j, '{0,updatedAt}', '999') from r), 0)$q$, 'another account cannot overwrite a recipe');
select pg_temp.ok((select count(*) from public.entries) = 0, 'another account sees nothing in the table');
select pg_temp.ok(jsonb_array_length(public.sync_entries('[]', 0) -> 'entries') = 0, 'another account syncs nothing');
select pg_temp.refused(format('select public.sync_entries(%L, 0)', pg_temp.entry('{"name":"Hacked","updatedAt":999}')), 'another account cannot overwrite an entry');
select pg_temp.refused(format('insert into public.entries select gen_random_uuid(), %L, ''food'', ''x'', 1, 1, 1, ''2026-01-01'', ''10:00'', 1, false, 1', :'me'), 'another account cannot add entries as me');

set local role anon; set local "request.jwt.claim.sub" = '';
select pg_temp.refused('select * from public.entries', 'signed-out visitors cannot read');
select pg_temp.refused('select public.sync_entries(''[]'', 0)', 'signed-out visitors cannot sync');
select pg_temp.refused('select * from public.recipes', 'signed-out visitors cannot read recipes');
select pg_temp.refused('select public.sync_recipes(''[]'', 0)', 'signed-out visitors cannot sync recipes');
set local role authenticated; set local "request.jwt.claim.sub" = :'me';
select pg_temp.ok((select name from public.entries) = 'New', 'my entry is untouched');

-- 2-step sign-in
reset role; insert into auth.mfa_factors values (gen_random_uuid(), :'me', 'unverified'); set local role authenticated;
set local "request.jwt.claims" = '{"aal":"aal1"}';
select pg_temp.ok((select count(*) from public.entries) = 1, 'an unfinished 2-step setup does not lock me out');
reset role; update auth.mfa_factors set status = 'verified'; set local role authenticated;
select pg_temp.ok((select count(*) from public.entries) = 0 and (select count(*) from public.recipes) = 0, 'password alone reads nothing');
select pg_temp.ok(jsonb_array_length(public.sync_entries('[]', 0) -> 'entries') = 0, 'password alone syncs nothing');
select pg_temp.refused(format('select public.sync_entries(%L, 0)', pg_temp.entry('{"id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc"}')), 'password alone cannot add entries');
select pg_temp.refused(format('select public.sync_entries(%L, 0)', pg_temp.entry('{"updatedAt":99999}')), 'password alone cannot change entries');
select pg_temp.refused('select * from auth.mfa_factors', 'the app cannot read the 2-step records');
set local "request.jwt.claims" = '{}';
select pg_temp.ok((select count(*) from public.entries) = 0, 'a sign-in without a level reads nothing');
set local "request.jwt.claims" = '{"aal":"aal2"}';
select pg_temp.ok((select count(*) from public.entries) = 1 and (select count(*) from public.recipes) = 1, 'password and code open everything');
set local "request.jwt.claim.sub" = :'other';
select pg_temp.ok((select count(*) from public.entries) = 0, 'another account with a code still sees nothing of mine');
set local role anon;
select pg_temp.refused('select private.second_step_done()', 'visitors cannot call the 2-step check');
reset role; create table public.later (x int); set local role anon;
select pg_temp.refused('select * from public.later', 'tables added later start closed');
rollback;
