-- 059 · Review fix: Build and Deploy inside stage 5 (9 Dec 2026)
--
-- Build: the AI drafts the change (Apex / LWC / Aura / Flow + tests) from the APPROVED changes,
-- reading the code or metadata attached to the ticket. Every build needs a human code review
-- (approve / reject with a reason) before it can be deployed. Builds are flagged AI-assisted.
-- Deploy: the Cockpit deploys an approved build through the Salesforce Metadata API with
-- RunSpecifiedTests, to a SANDBOX or Developer Edition org only (checked on the org itself by the
-- edge function; production orgs are refused). A successful deploy fills the stage-5 deployment
-- record, so the existing gate and the locked production step are unchanged.
-- The manual "record a deployment" path stays as a fallback.

alter table public.ticket_review_sessions drop constraint if exists ticket_review_sessions_generating_check;
alter table public.ticket_review_sessions add constraint ticket_review_sessions_generating_check
  check (generating in ('analysis', 'scope', 'change', 'test', 'document', 'build'));

create table if not exists public.ticket_review_builds (
  id text primary key default gen_random_uuid()::text,
  session_id text not null references public.ticket_review_sessions(id) on delete cascade,
  version integer not null,
  status text not null default 'ready' check (status in ('ready', 'approved', 'rejected')),
  summary_md text,
  files jsonb not null default '[]'::jsonb,       -- [{path, action: modify|create, original, content}]
  test_classes text[] not null default '{}',
  source_note text,                               -- which attachments were read
  ai_assisted boolean not null default true,
  context text,                                   -- what the reviewer asked for
  model text,
  usage jsonb,
  reviewed_by text,
  reviewed_at timestamptz,
  review_note text,
  superseded boolean not null default false,
  created_by text,
  created_at timestamptz not null default now(),
  unique (session_id, version)
);

create table if not exists public.ticket_review_deploys (
  id text primary key default gen_random_uuid()::text,
  session_id text not null references public.ticket_review_sessions(id) on delete cascade,
  build_id text not null references public.ticket_review_builds(id) on delete cascade,
  status text not null default 'running' check (status in ('running', 'succeeded', 'failed')),
  org_id text,
  org_name text,
  org_type text,
  is_sandbox boolean,
  sf_username text,
  sf_deploy_id text,
  test_level text,
  tests_run integer,
  tests_failed integer,
  coverage jsonb,
  log text not null default '',
  started_by text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists ticket_review_deploys_session_idx on public.ticket_review_deploys (session_id, started_at desc);

do $$
declare t text;
begin
  foreach t in array array['ticket_review_builds', 'ticket_review_deploys'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "Authorized users read" on public.%I', t);
    execute format('create policy "Authorized users read" on public.%I for select to authenticated using (is_authorized_user())', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;

-- Reopening stage 4 or earlier also clears builds (they were made from the old decisions).
create or replace function public.review_reopen(p_session text, p_stage smallint, p_actor text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; cleared int;
begin
  select * into s from ticket_review_sessions where id = p_session;
  if s.stage <= p_stage and not (p_stage = 2 and s.scope_submitted_at is not null) then return; end if;
  update ticket_review_items set superseded = true
   where session_id = p_session and not superseded and review_stage_of(kind) > p_stage;
  get diagnostics cleared = row_count;
  if p_stage <= 4 then
    update ticket_review_builds set superseded = true where session_id = p_session and not superseded;
  end if;
  update ticket_review_sessions set
    stage = p_stage,
    scope_submitted_at = case when p_stage <= 2 then null else scope_submitted_at end,
    deploy_status = case when p_stage <= 4 then 'not_deployed' else deploy_status end,
    deploy_ref = case when p_stage <= 4 then null else deploy_ref end,
    deploy_log = case when p_stage <= 4 then null else deploy_log end,
    deployed_by = case when p_stage <= 4 then null else deployed_by end,
    deployed_at = case when p_stage <= 4 then null else deployed_at end,
    prod_status = 'locked', prod_approved_by = null, prod_approved_at = null, prod_ref = null,
    updated_at = now()
   where id = p_session;
  perform review_log(p_session, 'system', 'Cockpit', p_stage, 'Later stages reopened',
    format('A decision in stage %s changed, so stages %s–6 must be decided again (%s items cleared).',
           p_stage, p_stage + 1, cleared));
end $$;
revoke all on function public.review_reopen(text, smallint, text) from public, anon, authenticated;

-- Reviewer asks the AI for a build (stage 5).
create or replace function public.review_request_build(p_session text, p_context text default null)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions := review_lock(p_session); me text := review_me();
begin
  if s.stage <> 5 then raise exception 'Build is available once the test plan is confirmed (stage 5)'; end if;
  if exists (select 1 from ticket_review_deploys where session_id = p_session and status = 'running') then
    raise exception 'A deployment is running'; end if;
  update ticket_review_sessions set generating = 'build', generating_since = now(), error = null, updated_at = now()
   where id = p_session;
  perform review_log(p_session, 'human', me, 5::smallint, 'Build requested',
    nullif(left(trim(coalesce(p_context, '')), 300), ''));
end $$;

-- Human code review of a build. Any Cockpit user may review; the name is recorded.
create or replace function public.review_build_decide(p_build text, p_approve boolean, p_note text default null)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare b ticket_review_builds; s ticket_review_sessions; me text := review_me();
begin
  if me is null then raise exception 'Sign in as an authorised user'; end if;
  select * into b from ticket_review_builds where id = p_build for update;
  if not found then raise exception 'Build not found'; end if;
  if b.superseded then raise exception 'This build was cleared when an earlier stage changed'; end if;
  if b.status <> 'ready' then raise exception 'This build was already reviewed (%)', b.status; end if;
  select * into s from ticket_review_sessions where id = b.session_id;
  if s.status <> 'open' or s.stage <> 5 then raise exception 'The review is not at the build and deploy stage'; end if;
  if not p_approve and coalesce(trim(p_note), '') = '' then raise exception 'Give a reason when you reject a build'; end if;
  update ticket_review_builds set status = case when p_approve then 'approved' else 'rejected' end,
         reviewed_by = me, reviewed_at = now(), review_note = nullif(trim(coalesce(p_note, '')), '')
   where id = p_build;
  perform review_log(b.session_id, 'human', me, 5::smallint,
    'Human code review: build v' || b.version || case when p_approve then ' approved' else ' rejected' end,
    nullif(trim(coalesce(p_note, '')), ''));
end $$;

-- Edge function (service role) writes the AI build.
create or replace function public.review_ai_put_build(p_session text, p_summary text, p_files jsonb, p_tests text[],
                                                      p_source_note text, p_context text, p_by text,
                                                      p_model text default null, p_usage jsonb default null)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; v int; bid text;
begin
  select * into s from ticket_review_sessions where id = p_session for update;
  if s.generating is distinct from 'build' then raise exception 'Not waiting for a build'; end if;
  select coalesce(max(version), 0) + 1 into v from ticket_review_builds where session_id = p_session;
  insert into ticket_review_builds (session_id, version, summary_md, files, test_classes, source_note, context,
                                    model, usage, created_by)
  values (p_session, v, p_summary, coalesce(p_files, '[]'::jsonb), coalesce(p_tests, '{}'), p_source_note, p_context,
          p_model, p_usage, p_by)
  returning id into bid;
  update ticket_review_sessions set generating = null, generating_since = null, error = null, updated_at = now()
   where id = p_session;
  perform review_log(p_session, 'ai', coalesce(p_model, 'AI'), 5::smallint,
    'Drafted build v' || v || ' (AI-assisted)',
    jsonb_array_length(coalesce(p_files, '[]'::jsonb)) || ' files; tests: ' || coalesce(array_to_string(p_tests, ', '), '—'));
  return bid;
end $$;
revoke all on function public.review_ai_put_build(text, text, jsonb, text[], text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.review_ai_put_build(text, text, jsonb, text[], text, text, text, text, jsonb) to service_role;

-- Edge function (service role) opens a deployment after logging in to the target org.
create or replace function public.review_deploy_begin(p_session text, p_build text, p_by text, p_org_id text, p_org_name text,
                                                      p_org_type text, p_is_sandbox boolean, p_username text, p_test_level text)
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
  insert into ticket_review_deploys (session_id, build_id, org_id, org_name, org_type, is_sandbox, sf_username, test_level, started_by)
  values (p_session, p_build, p_org_id, p_org_name, p_org_type, p_is_sandbox, p_username, p_test_level, lower(p_by))
  returning id into did;
  perform review_log(p_session, 'human', lower(p_by), 5::smallint, 'Deployment started: build v' || b.version,
    concat_ws(' · ', p_org_name, p_org_type, p_username, p_test_level));
  return did;
end $$;
revoke all on function public.review_deploy_begin(text, text, text, text, text, text, boolean, text, text) from public, anon, authenticated;
grant execute on function public.review_deploy_begin(text, text, text, text, text, text, boolean, text, text) to service_role;

create or replace function public.review_deploy_log(p_deploy text, p_line text)
returns void language sql security definer set search_path = public, pg_temp as $$
  update ticket_review_deploys set log = right(log || to_char(now() at time zone 'utc', 'HH24:MI:SS') || '  ' || p_line || E'\n', 20000)
   where id = p_deploy;
$$;
revoke all on function public.review_deploy_log(text, text) from public, anon, authenticated;
grant execute on function public.review_deploy_log(text, text) to service_role;

create or replace function public.review_deploy_finish(p_deploy text, p_ok boolean, p_sf_id text, p_tests_run int,
                                                       p_tests_failed int, p_coverage jsonb, p_summary text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare d ticket_review_deploys; s ticket_review_sessions; b ticket_review_builds;
begin
  select * into d from ticket_review_deploys where id = p_deploy for update;
  if not found or d.status <> 'running' then return; end if;
  update ticket_review_deploys set status = case when p_ok then 'succeeded' else 'failed' end, sf_deploy_id = p_sf_id,
         tests_run = p_tests_run, tests_failed = p_tests_failed, coverage = p_coverage, finished_at = now(),
         log = right(log || to_char(now() at time zone 'utc', 'HH24:MI:SS') || '  ' || coalesce(p_summary, '') || E'\n', 20000)
   where id = p_deploy returning * into d;
  select * into s from ticket_review_sessions where id = d.session_id for update;
  select * into b from ticket_review_builds where id = d.build_id;
  if s.status = 'open' and s.stage = 5 then
    update ticket_review_sessions set deploy_target = coalesce(d.org_name, 'sandbox') || ' (' || coalesce(d.org_type, '') || ')',
           deploy_status = case when p_ok then 'succeeded' else 'failed' end,
           deploy_ref = p_sf_id, deploy_log = d.log, deployed_by = d.started_by, deployed_at = now(), updated_at = now()
     where id = d.session_id;
  end if;
  perform review_log(d.session_id, 'system', 'Salesforce Metadata API', 5::smallint,
    'Deployment ' || case when p_ok then 'succeeded' else 'failed' end || ': build v' || b.version,
    concat_ws(' · ', d.org_name, p_sf_id, coalesce(p_tests_run, 0) || ' tests, ' || coalesce(p_tests_failed, 0) || ' failed', left(p_summary, 160)));
end $$;
revoke all on function public.review_deploy_finish(text, boolean, text, int, int, jsonb, text) from public, anon, authenticated;
grant execute on function public.review_deploy_finish(text, boolean, text, int, int, jsonb, text) to service_role;

revoke all on function public.review_request_build(text, text) from public, anon;
grant execute on function public.review_request_build(text, text) to authenticated;
revoke all on function public.review_build_decide(text, boolean, text) from public, anon;
grant execute on function public.review_build_decide(text, boolean, text) to authenticated;
