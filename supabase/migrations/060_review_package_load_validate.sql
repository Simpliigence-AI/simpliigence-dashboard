-- 060 · Load a package into an org from the Cockpit, and "Validate only" (10 Dec 2026)
--
-- 1. Load package: deploys ALL the metadata attached to a ticket (the client's package, e.g. the
--    Exercise 2 USB stick) into a sandbox or Developer Edition org, so that org mirrors the
--    client's "production" before the fix is built. No command line needed. Not tied to a
--    review; recorded per ticket, with a system note on the ticket (audit trail).
-- 2. Validate only: a check-only deployment (compile + tests, nothing changed in the org), for
--    the baseline load and for the build deploy. A validation never fills the stage-5
--    deployment record; only a real deployment does.

alter table public.ticket_review_deploys alter column session_id drop not null;
alter table public.ticket_review_deploys alter column build_id drop not null;
alter table public.ticket_review_deploys add column if not exists kind text not null default 'build';
alter table public.ticket_review_deploys drop constraint if exists ticket_review_deploys_kind_check;
alter table public.ticket_review_deploys add constraint ticket_review_deploys_kind_check check (kind in ('build', 'baseline'));
alter table public.ticket_review_deploys add column if not exists ticket_id text references public.tickets(id) on delete cascade;
alter table public.ticket_review_deploys add column if not exists check_only boolean not null default false;
create index if not exists ticket_review_deploys_ticket_idx on public.ticket_review_deploys (ticket_id, started_at desc);

update public.ticket_review_deploys d set ticket_id = s.ticket_id
  from public.ticket_review_sessions s where s.id = d.session_id and d.ticket_id is null;

-- Build deploy: same as 059, plus check-only and the ticket id.
drop function if exists public.review_deploy_begin(text, text, text, text, text, text, boolean, text, text);
create or replace function public.review_deploy_begin(p_session text, p_build text, p_by text, p_org_id text, p_org_name text,
                                                      p_org_type text, p_is_sandbox boolean, p_username text, p_test_level text,
                                                      p_check_only boolean default false)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; b ticket_review_builds; did text;
begin
  select * into s from ticket_review_sessions where id = p_session for update;
  if s.status <> 'open' or s.stage <> 5 then raise exception 'The review is not at the build and deploy stage'; end if;
  if lower(s.reviewer_email) <> lower(p_by) then raise exception 'Only the reviewer (%) can deploy', s.reviewer_email; end if;
  if s.generating is not null then raise exception 'The AI is still working on this review'; end if;
  select * into b from ticket_review_builds where id = p_build and session_id = p_session;
  if not found or b.superseded then raise exception 'Build not found on this review'; end if;
  if b.status <> 'approved' then raise exception 'The build needs a human code review approval before it can be deployed'; end if;
  if exists (select 1 from ticket_review_deploys where session_id = p_session and status = 'running') then
    raise exception 'A deployment is already running'; end if;
  insert into ticket_review_deploys (session_id, ticket_id, build_id, kind, check_only, org_id, org_name, org_type, is_sandbox,
                                     sf_username, test_level, started_by)
  values (p_session, s.ticket_id, p_build, 'build', coalesce(p_check_only, false), p_org_id, p_org_name, p_org_type, p_is_sandbox,
          p_username, p_test_level, lower(p_by))
  returning id into did;
  perform review_log(p_session, 'human', lower(p_by), 5::smallint,
    case when p_check_only then 'Validation started (check only): build v' else 'Deployment started: build v' end || b.version,
    concat_ws(' · ', p_org_name, p_org_type, p_username, p_test_level));
  return did;
end $$;
revoke all on function public.review_deploy_begin(text, text, text, text, text, text, boolean, text, text, boolean) from public, anon, authenticated;
grant execute on function public.review_deploy_begin(text, text, text, text, text, text, boolean, text, text, boolean) to service_role;

create or replace function public.review_deploy_finish(p_deploy text, p_ok boolean, p_sf_id text, p_tests_run int,
                                                       p_tests_failed int, p_coverage jsonb, p_summary text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare d ticket_review_deploys; s ticket_review_sessions; b ticket_review_builds; what text;
begin
  select * into d from ticket_review_deploys where id = p_deploy for update;
  if not found or d.status <> 'running' then return; end if;
  update ticket_review_deploys set status = case when p_ok then 'succeeded' else 'failed' end, sf_deploy_id = p_sf_id,
         tests_run = p_tests_run, tests_failed = p_tests_failed, coverage = p_coverage, finished_at = now(),
         log = right(log || to_char(now() at time zone 'utc', 'HH24:MI:SS') || '  ' || coalesce(p_summary, '') || E'\n', 20000)
   where id = p_deploy returning * into d;
  what := case when d.check_only then 'Validation' else 'Deployment' end;

  if d.kind = 'baseline' then
    insert into ticket_messages (id, ticket_id, direction, from_email, body_text, received_at, created_by)
    values (gen_random_uuid()::text, d.ticket_id, 'system', d.started_by,
            'Package load ' || case when d.check_only then '(validate only) ' else '' end
              || case when p_ok then 'succeeded' else 'failed' end || ' into ' || coalesce(d.org_name, 'org')
              || ' (' || coalesce(d.org_type, '') || ') as ' || coalesce(d.sf_username, '') || coalesce(' · ' || p_sf_id, '')
              || coalesce(E'\n' || p_summary, ''),
            now(), d.started_by);
    return;
  end if;

  select * into s from ticket_review_sessions where id = d.session_id for update;
  select * into b from ticket_review_builds where id = d.build_id;
  if not d.check_only and s.status = 'open' and s.stage = 5 then
    update ticket_review_sessions set deploy_target = coalesce(d.org_name, 'sandbox') || ' (' || coalesce(d.org_type, '') || ')',
           deploy_status = case when p_ok then 'succeeded' else 'failed' end,
           deploy_ref = p_sf_id, deploy_log = d.log, deployed_by = d.started_by, deployed_at = now(), updated_at = now()
     where id = d.session_id;
  end if;
  perform review_log(d.session_id, 'system', 'Salesforce Metadata API', 5::smallint,
    what || ' ' || case when p_ok then 'succeeded' else 'failed' end || ': build v' || b.version,
    concat_ws(' · ', d.org_name, p_sf_id, coalesce(p_tests_run, 0) || ' tests, ' || coalesce(p_tests_failed, 0) || ' failed', left(p_summary, 160)));
end $$;
revoke all on function public.review_deploy_finish(text, boolean, text, int, int, jsonb, text) from public, anon, authenticated;
grant execute on function public.review_deploy_finish(text, boolean, text, int, int, jsonb, text) to service_role;

-- Package load (service role; the edge function checks the caller is a signed-in Cockpit user).
create or replace function public.review_baseline_begin(p_ticket text, p_by text, p_org_id text, p_org_name text, p_org_type text,
                                                        p_is_sandbox boolean, p_username text, p_check_only boolean, p_summary text)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare did text;
begin
  if not exists (select 1 from authorized_users where lower(email) = lower(p_by)) then raise exception 'Not a Cockpit user'; end if;
  if not exists (select 1 from tickets where id = p_ticket) then raise exception 'Ticket not found'; end if;
  if exists (select 1 from ticket_review_deploys where ticket_id = p_ticket and kind = 'baseline' and status = 'running') then
    raise exception 'A package load is already running on this ticket'; end if;
  insert into ticket_review_deploys (ticket_id, kind, check_only, org_id, org_name, org_type, is_sandbox, sf_username, test_level, started_by)
  values (p_ticket, 'baseline', coalesce(p_check_only, false), p_org_id, p_org_name, p_org_type, p_is_sandbox, p_username, 'NoTestRun', lower(p_by))
  returning id into did;
  insert into ticket_messages (id, ticket_id, direction, from_email, body_text, received_at, created_by)
  values (gen_random_uuid()::text, p_ticket, 'system', lower(p_by),
          'Package load ' || case when p_check_only then '(validate only) ' else '' end || 'started by ' || lower(p_by)
            || ' into ' || coalesce(p_org_name, 'org') || ' (' || coalesce(p_org_type, '') || ') as ' || coalesce(p_username, '')
            || coalesce(E'\n' || p_summary, ''),
          now(), lower(p_by));
  return did;
end $$;
revoke all on function public.review_baseline_begin(text, text, text, text, text, boolean, text, boolean, text) from public, anon, authenticated;
grant execute on function public.review_baseline_begin(text, text, text, text, text, boolean, text, boolean, text) to service_role;
