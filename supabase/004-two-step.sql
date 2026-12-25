-- Makes the database itself require 2-step sign-in. Run once, after 003-recipes.sql. No food or recipe data is changed.
-- Until an account turns 2-step sign-in on, nothing changes for it. Afterwards a password alone opens nothing.
create schema private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

create function private.second_step_done() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(auth.jwt() ->> 'aal', '') = 'aal2'
      or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
$$;
revoke all on function private.second_step_done() from public;
grant execute on function private.second_step_done() to authenticated;

-- "Restrictive" rules apply on top of the "only your own rows" rules.
create policy "second step" on public.entries as restrictive for all to authenticated
  using ((select private.second_step_done())) with check ((select private.second_step_done()));
create policy "second step" on public.recipes as restrictive for all to authenticated
  using ((select private.second_step_done())) with check ((select private.second_step_done()));

-- Tables added later start closed instead of open.
alter default privileges in schema public revoke all on tables from anon, authenticated;
