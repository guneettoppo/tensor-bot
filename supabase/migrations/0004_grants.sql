-- Migration 0004: PostgREST role grants.
--
-- Objects created from the Supabase SQL Editor are owned by `postgres`, so the
-- API roles do not automatically inherit privileges on them. Without this,
-- PostgREST answers 42501 / 403 "permission denied for table ..." even when
-- using the service_role key.
--
-- RLS stays the security boundary for `authenticated`; `service_role` bypasses
-- RLS by design and is only used from server-side code.
-- `anon` is intentionally not granted table access: every public read in this
-- app goes through a server route using the service role.

grant usage on schema public to authenticated, service_role;

grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;

grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on all functions in schema public to authenticated;

-- Future objects created by the same role inherit the same privileges.
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
alter default privileges in schema public grant execute on functions to service_role;

alter default privileges in schema public
  grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema public
  grant usage, select on sequences to authenticated;
alter default privileges in schema public
  grant execute on functions to authenticated;
