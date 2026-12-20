-- 069 · Review fix: build from the org login, and production (19 Dec 2026)
--
-- 1. Build from the org: the build no longer needs metadata attached to the ticket. With an org
--    login (the saved login for the ticket's account, or one entered for the build), the edge
--    function reads the components the approved changes touch straight from the org (Metadata API
--    retrieve, read-only — any org, production included) and files the snapshot on the ticket.
--    No database change is needed for this.
-- 2. Production: the deploy step now recognises a production login instead of refusing it.
--      - Validate only (check-only, changes nothing) is allowed in production at stage 5. A passing
--        production validation fills the stage-5 deployment record (marked as a production
--        validation) when no sandbox deployment has, so a change can go straight to production.
--      - A real production deploy needs the named approver's sign-off (prod_status = 'approved',
--        unchanged rules: approver ≠ reviewer, CAB / client reference). Reviewer or approver may
--        then promote the approved build. The result is recorded in prod_deploy_*.
--      - Package load stays sandbox / Developer Edition only (edge function).

alter table public.ticket_review_deploys add column if not exists target text not null default 'sandbox';
alter table public.ticket_review_deploys drop constraint if exists ticket_review_deploys_target_check;
alter table public.ticket_review_deploys add constraint ticket_review_deploys_target_check check (target in ('sandbox', 'production'));

alter table public.ticket_review_sessions add column if not exists deploy_kind text;
alter table public.ticket_review_sessions drop constraint if exists ticket_review_sessions_deploy_kind_check;
alter table public.ticket_review_sessions add constraint ticket_review_sessions_deploy_kind_check
  check (deploy_kind is null or deploy_kind in ('sandbox', 'production_validation'));
alter table public.ticket_review_sessions add column if not exists prod_deploy_status text not null default 'not_deployed';
alter table public.ticket_review_sessions drop constraint if exists ticket_review_sessions_prod_deploy_status_check;
alter table public.ticket_review_sessions add constraint ticket_review_sessions_prod_deploy_status_check
  check (prod_deploy_status in ('not_deployed', 'succeeded', 'failed'));
alter table public.ticket_review_sessions add column if not exists prod_deploy_target text;
alter table public.ticket_review_sessions add column if not exists prod_deploy_ref text;
alter table public.ticket_review_sessions add column if not exists prod_deployed_by text;
alter table public.ticket_review_sessions add column if not exists prod_deployed_at timestamptz;

drop function if exists public.review_deploy_begin(text, text, text, text, text, text, boolean, text, text, boolean);
create or replace function public.review_deploy_begin(p_session text, p_build text, p_by text, p_org_id text, p_org_name text,
                                                      p_org_type text, p_is_sandbox boolean, p_username text, p_test_level text,
                                                      p_check_only boolean default false, p_target text default 'sandbox')
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; b ticket_review_builds; did text; prod boolean := coalesce(p_target, 'sandbox') = 'production';
        chk boolean := coalesce(p_check_only, false); me text := lower(p_by);
begin
  select * into s from ticket_review_sessions where id = p_session for update;
  if not found then raise exception 'Review not found'; end if;
  if s.generating is not null then raise exception 'The AI is still working on this review'; end if;
  if prod and not chk then
    -- Promotion: after the approver's sign-off (stage 6 or later), reviewer or approver.
    if s.status = 'archived' then raise exception 'This review is archived'; end if;
    if s.prod_status <> 'approved' then
      raise exception 'Production deploy is locked until the approver (%) signs off the change', coalesce(s.approver_email, 'not named'); end if;
    if me <> lower(s.reviewer_email) and me <> lower(coalesce(s.approver_email, '')) then
      raise exception 'Only the reviewer or the approver can promote to production'; end if;
  else
    if s.status <> 'open' or s.stage <> 5 then raise exception 'The review is not at the build and deploy stage'; end if;
    if prod then
      if me <> lower(s.reviewer_email) and me <> lower(coalesce(s.approver_email, '')) then
        raise exception 'Only the reviewer or the approver can validate in production'; end if;
    elsif me <> lower(s.reviewer_email) then
      raise exception 'Only the reviewer (%) can deploy', s.reviewer_email; end if;
  end if;
  select * into b from ticket_review_builds where id = p_build and session_id = p_session;
  if not found or b.superseded then raise exception 'Build not found on this review'; end if;
  if b.status <> 'approved' then raise exception 'The build needs a human code review approval before it can be deployed'; end if;
  if exists (select 1 from ticket_review_deploys where session_id = p_session and status = 'running') then
    raise exception 'A deployment is already running'; end if;
  insert into ticket_review_deploys (session_id, ticket_id, build_id, kind, check_only, target, org_id, org_name, org_type, is_sandbox,
                                     sf_username, test_level, started_by)
  values (p_session, s.ticket_id, p_build, 'build', chk, case when prod then 'production' else 'sandbox' end, p_org_id, p_org_name,
          p_org_type, p_is_sandbox, p_username, p_test_level, me)
  returning id into did;
  perform review_log(p_session, 'human', me, 5::smallint,
    case when chk then 'Validation started (check only' || case when prod then ', PRODUCTION' else '' end || '): build v'
         when prod then 'PRODUCTION deployment started: build v'
         else 'Deployment started: build v' end || b.version,
    concat_ws(' · ', p_org_name, p_org_type, p_username, p_test_level));
  return did;
end $$;
revoke all on function public.review_deploy_begin(text, text, text, text, text, text, boolean, text, text, boolean, text) from public, anon, authenticated;
grant execute on function public.review_deploy_begin(text, text, text, text, text, text, boolean, text, text, boolean, text) to service_role;

create or replace function public.review_deploy_finish(p_deploy text, p_ok boolean, p_sf_id text, p_tests_run int,
                                                       p_tests_failed int, p_coverage jsonb, p_summary text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare d ticket_review_deploys; s ticket_review_sessions; b ticket_review_builds; what text; prod boolean;
begin
  select * into d from ticket_review_deploys where id = p_deploy for update;
  if not found or d.status <> 'running' then return; end if;
  update ticket_review_deploys set status = case when p_ok then 'succeeded' else 'failed' end, sf_deploy_id = p_sf_id,
         tests_run = p_tests_run, tests_failed = p_tests_failed, coverage = p_coverage, finished_at = now(),
         log = right(log || to_char(now() at time zone 'utc', 'HH24:MI:SS') || '  ' || coalesce(p_summary, '') || E'\n', 20000)
   where id = p_deploy returning * into d;
  prod := d.target = 'production';
  what := case when d.check_only then 'Validation' else 'Deployment' end || case when prod then ' (production)' else '' end;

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

  if prod and not d.check_only then
    update ticket_review_sessions set prod_deploy_status = case when p_ok then 'succeeded' else 'failed' end,
           prod_deploy_target = coalesce(d.org_name, 'production') || ' (' || coalesce(d.org_type, 'Production') || ')',
           prod_deploy_ref = p_sf_id, prod_deployed_by = d.started_by, prod_deployed_at = now(), updated_at = now()
     where id = d.session_id;
    insert into ticket_messages (id, ticket_id, direction, from_email, body_text, received_at, created_by)
    values (gen_random_uuid()::text, d.ticket_id, 'system', d.started_by,
            'Production deployment ' || case when p_ok then 'succeeded' else 'failed' end || ': build v' || b.version
              || ' into ' || coalesce(d.org_name, 'org') || ' as ' || coalesce(d.sf_username, '') || coalesce(' · ' || p_sf_id, '')
              || ' · approved by ' || coalesce(s.prod_approved_by, '?') || ' (' || coalesce(s.prod_ref, '') || ')'
              || coalesce(E'\n' || p_summary, ''),
            now(), d.started_by);
  elsif not d.check_only and s.status = 'open' and s.stage = 5 then
    update ticket_review_sessions set deploy_target = coalesce(d.org_name, 'sandbox') || ' (' || coalesce(d.org_type, '') || ')',
           deploy_status = case when p_ok then 'succeeded' else 'failed' end, deploy_kind = 'sandbox',
           deploy_ref = p_sf_id, deploy_log = d.log, deployed_by = d.started_by, deployed_at = now(), updated_at = now()
     where id = d.session_id;
  elsif prod and d.check_only and p_ok and s.status = 'open' and s.stage = 5
        and not (s.deploy_status = 'succeeded' and coalesce(s.deploy_kind, 'sandbox') = 'sandbox') then
    -- Straight to production: a passing production validation stands in for the sandbox deployment.
    update ticket_review_sessions set deploy_target = coalesce(d.org_name, 'production') || ' (Production — validated, not deployed)',
           deploy_status = 'succeeded', deploy_kind = 'production_validation',
           deploy_ref = p_sf_id, deploy_log = d.log, deployed_by = d.started_by, deployed_at = now(), updated_at = now()
     where id = d.session_id;
  end if;
  perform review_log(d.session_id, 'system', 'Salesforce Metadata API', 5::smallint,
    what || ' ' || case when p_ok then 'succeeded' else 'failed' end || ': build v' || b.version,
    concat_ws(' · ', d.org_name, p_sf_id, coalesce(p_tests_run, 0) || ' tests, ' || coalesce(p_tests_failed, 0) || ' failed', left(p_summary, 160)));
end $$;
revoke all on function public.review_deploy_finish(text, boolean, text, int, int, jsonb, text) from public, anon, authenticated;
grant execute on function public.review_deploy_finish(text, boolean, text, int, int, jsonb, text) to service_role;
