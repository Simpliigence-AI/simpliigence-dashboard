-- 058 · Review Fix checklist on Concierge tickets (9 Dec 2026)
--
-- A staged checklist: the AI proposes at every stage, a named person decides each item before
-- the next stage unlocks. Ends in a change design document that is also filed as a knowledge
-- base entry. Every human decision is a timestamped event (the audit trail).
--
-- Stages (ticket_review_sessions.stage = the furthest stage unlocked):
--   1 Symptom and impact   items kind 'analysis'  decisions: applicable | not_applicable
--   2 Scope and impact     items kind 'scope'     decisions: impacted | not_applicable | needs_review
--   3 Proposed changes     items kind 'change'    decisions: approved | rejected
--   4 Testing checklist    items kind 'test'      decisions: planned | (null = not ticked)
--   5 Deployment           record-only: target, result, reference, log. Production stays locked
--                          until an approver (not the reviewer) signs off.
--   6 Design document      built from the verified decisions only; versioned; KB entry filed.
--
-- Separate from the existing "Independent code review" (ticket_fix_reviews, 050) and the deep
-- dives (053, 054): those are read here as evidence, never changed.
--
-- The browser can only read these tables. Every change goes through the functions below, which
-- check the gate on the server. AI proposals are written only by the edge function
-- concierge-review-checklist with the service role (review_ai_put).

create table if not exists public.ticket_review_sessions (
  id text primary key default gen_random_uuid()::text,
  ticket_id text not null references public.tickets(id) on delete cascade,
  stage smallint not null default 1 check (stage between 1 and 6),
  status text not null default 'open' check (status in ('open', 'done', 'archived')),
  reviewer_email text not null,
  approver_email text,
  -- stage 1 (AI)
  symptom_md text,
  impact_md text,
  kb_matches jsonb not null default '[]'::jsonb,
  -- stage 2
  scope_submitted_at timestamptz,
  -- stage 4
  regression_context text,
  -- stage 5 (record-only)
  deploy_target text,
  deploy_status text not null default 'not_deployed'
    check (deploy_status in ('not_deployed', 'succeeded', 'failed')),
  deploy_ref text,
  deploy_log text,
  deployed_by text,
  deployed_at timestamptz,
  prod_status text not null default 'locked' check (prod_status in ('locked', 'approved')),
  prod_approved_by text,
  prod_approved_at timestamptz,
  prod_ref text,
  -- AI work in progress: which stage the edge function is proposing for, or null
  generating text check (generating in ('analysis', 'scope', 'change', 'test', 'document')),
  generating_since timestamptz,
  error text,
  model text,
  usage jsonb not null default '{}'::jsonb,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ticket_review_sessions_ticket_idx
  on public.ticket_review_sessions (ticket_id, created_at desc);

create table if not exists public.ticket_review_items (
  id text primary key default gen_random_uuid()::text,
  session_id text not null references public.ticket_review_sessions(id) on delete cascade,
  kind text not null check (kind in ('analysis', 'scope', 'change', 'test')),
  code text not null,                       -- A1, S1, C1, T1 ...
  title text not null,
  body text,                                -- evidence / AI assessment / description
  area text,                                -- scope: Apex, Flows, ...; test: type
  severity text,                            -- scope: High | Medium | Low
  confidence integer,                       -- analysis: 0-100
  effort_hours numeric,                     -- change
  source_codes text[] not null default '{}',-- traceability: change <- analysis/scope, test <- change/scope
  origin text not null default 'ai' check (origin in ('ai', 'human')),
  ai_suggestion jsonb,
  decision text,
  note text,
  decided_by text,
  decided_at timestamptz,
  superseded boolean not null default false, -- cleared when an earlier stage was reopened
  sort integer not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists ticket_review_items_session_idx
  on public.ticket_review_items (session_id, kind, superseded, sort);

create table if not exists public.ticket_review_events (
  id text primary key default gen_random_uuid()::text,
  session_id text not null references public.ticket_review_sessions(id) on delete cascade,
  at timestamptz not null default now(),
  actor_type text not null check (actor_type in ('ai', 'human', 'system')),
  actor text,
  stage smallint,
  action text not null,
  detail text
);
create index if not exists ticket_review_events_session_idx on public.ticket_review_events (session_id, at);

create table if not exists public.ticket_review_docs (
  id text primary key default gen_random_uuid()::text,
  session_id text not null references public.ticket_review_sessions(id) on delete cascade,
  version integer not null,
  doc_md text not null,
  created_by text,
  created_at timestamptz not null default now(),
  unique (session_id, version)
);

-- Knowledge base: one entry per design document version that was filed.
create table if not exists public.review_kb_entries (
  id text primary key default gen_random_uuid()::text,
  session_id text references public.ticket_review_sessions(id) on delete set null,
  doc_id text references public.ticket_review_docs(id) on delete set null,
  ticket_id text references public.tickets(id) on delete set null,
  ticket_number text,
  account text,
  title text,
  pattern text,
  signature text,
  check_first text,
  root_cause text,
  ruled_out text,                            -- hypotheses humans ruled out, with reasons
  tags text[] not null default '{}',
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists review_kb_entries_account_idx on public.review_kb_entries (lower(account), created_at desc);
create index if not exists review_kb_entries_tags_idx on public.review_kb_entries using gin (tags);

-- Read-only for authorised users; writes through the functions.
do $$
declare t text;
begin
  foreach t in array array['ticket_review_sessions', 'ticket_review_items', 'ticket_review_events',
                           'ticket_review_docs', 'review_kb_entries'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "Authorized users read" on public.%I', t);
    execute format('create policy "Authorized users read" on public.%I for select to authenticated using (is_authorized_user())', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;

-- Helpers --------------------------------------------------------------------------------

create or replace function public.review_me() returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select lower(email) from auth.users where id = auth.uid() and is_authorized_user();
$$;

create or replace function public.review_log(p_session text, p_actor_type text, p_actor text,
                                             p_stage smallint, p_action text, p_detail text)
returns void language sql security definer set search_path = public, pg_temp as $$
  insert into ticket_review_events (session_id, actor_type, actor, stage, action, detail)
  values (p_session, p_actor_type, p_actor, p_stage, p_action, p_detail);
$$;
revoke all on function public.review_log(text, text, text, smallint, text, text) from public, anon, authenticated;

create or replace function public.review_stage_of(p_kind text) returns smallint
language sql immutable as $$
  select case p_kind when 'analysis' then 1 when 'scope' then 2 when 'change' then 3 when 'test' then 4 end::smallint;
$$;

-- Load a session for a change by the signed-in reviewer; raises if not allowed.
create or replace function public.review_lock(p_session text, p_reviewer_only boolean default true)
returns public.ticket_review_sessions
language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; me text := review_me();
begin
  if me is null then raise exception 'Sign in as an authorised user'; end if;
  select * into s from ticket_review_sessions where id = p_session for update;
  if not found then raise exception 'Review not found'; end if;
  if s.status <> 'open' then raise exception 'This review is closed. Start a new review to change it.'; end if;
  if p_reviewer_only and lower(s.reviewer_email) <> me then
    raise exception 'Only the reviewer (%) can decide this review. Change the reviewer first.', s.reviewer_email;
  end if;
  if s.generating is not null then raise exception 'The AI is still preparing this stage. Wait for it to finish.'; end if;
  return s;
end $$;
revoke all on function public.review_lock(text, boolean) from public, anon, authenticated;

-- Reopen at stage p_stage: everything after it is cleared (kept, marked superseded) and must be
-- decided again. Called when a person changes a decision in an earlier stage.
create or replace function public.review_reopen(p_session text, p_stage smallint, p_actor text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; cleared int;
begin
  select * into s from ticket_review_sessions where id = p_session;
  if s.stage <= p_stage and not (p_stage = 2 and s.scope_submitted_at is not null) then return; end if;
  update ticket_review_items set superseded = true
   where session_id = p_session and not superseded and review_stage_of(kind) > p_stage;
  get diagnostics cleared = row_count;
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

-- Start ------------------------------------------------------------------------------------

create or replace function public.review_start(p_ticket text, p_approver text default null)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare me text := review_me(); sid text;
begin
  if me is null then raise exception 'Sign in as an authorised user'; end if;
  if not exists (select 1 from tickets where id = p_ticket) then raise exception 'Ticket not found'; end if;
  if nullif(trim(coalesce(p_approver, '')), '') is not null then
    if lower(trim(p_approver)) = me then
      raise exception 'The production approver must be someone other than the reviewer'; end if;
    if not exists (select 1 from authorized_users where lower(email) = lower(trim(p_approver))) then
      raise exception '% is not a Delivery Cockpit user', p_approver; end if;
  end if;
  update ticket_review_sessions set status = 'archived', updated_at = now()
   where ticket_id = p_ticket and status = 'open';
  insert into ticket_review_sessions (ticket_id, reviewer_email, approver_email, created_by, generating, generating_since)
  values (p_ticket, me, nullif(lower(trim(p_approver)), ''), me, 'analysis', now())
  returning id into sid;
  perform review_log(sid, 'human', me, 1::smallint, 'Review started', 'Reviewer: ' || me ||
    coalesce('; production approver: ' || nullif(lower(trim(p_approver)), ''), ''));
  return sid;
end $$;

create or replace function public.review_set_people(p_session text, p_reviewer text, p_approver text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions := review_lock(p_session, false); me text := review_me();
        r text := lower(trim(coalesce(p_reviewer, ''))); a text := nullif(lower(trim(coalesce(p_approver, ''))), '');
begin
  if r = '' then raise exception 'A reviewer is required'; end if;
  if not exists (select 1 from authorized_users where lower(email) = r) then
    raise exception '% is not a Delivery Cockpit user', r; end if;
  if a is not null and not exists (select 1 from authorized_users where lower(email) = a) then
    raise exception '% is not a Delivery Cockpit user', a; end if;
  if a = r then raise exception 'The production approver must be someone other than the reviewer'; end if;
  if s.prod_status = 'approved' and a is distinct from lower(s.approver_email) then
    raise exception 'Production is already approved; the approver cannot change now'; end if;
  update ticket_review_sessions set reviewer_email = r, approver_email = a, updated_at = now() where id = p_session;
  perform review_log(p_session, 'human', me, s.stage, 'People changed',
    format('Reviewer: %s; production approver: %s', r, coalesce(a, 'not set')));
end $$;

-- Decide one item ------------------------------------------------------------------------

create or replace function public.review_decide(p_item text, p_decision text, p_note text default null)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare it ticket_review_items; s ticket_review_sessions; me text := review_me(); st smallint;
        d text := nullif(p_decision, ''); label text;
begin
  select * into it from ticket_review_items where id = p_item;
  if not found then raise exception 'Item not found'; end if;
  s := review_lock(it.session_id);
  if it.superseded then raise exception 'This item was cleared when an earlier stage changed'; end if;
  st := review_stage_of(it.kind);
  if st > s.stage then raise exception 'Stage % is not unlocked yet', st; end if;
  if not ((it.kind = 'analysis' and d in ('applicable', 'not_applicable'))
       or (it.kind = 'scope' and d in ('impacted', 'not_applicable', 'needs_review'))
       or (it.kind = 'change' and d in ('approved', 'rejected'))
       or (it.kind = 'test' and (d is null or d = 'planned'))) then
    raise exception 'Decision % is not valid for a % item', coalesce(d, '(none)'), it.kind;
  end if;
  if it.kind = 'change' and d = 'rejected' and coalesce(trim(p_note), '') = '' then
    raise exception 'Give a reason when you reject a change';
  end if;

  if d is distinct from it.decision then
    -- A decision that changes an earlier stage invalidates the later ones.
    if s.stage > st or (st = 2 and s.scope_submitted_at is not null) then
      perform review_reopen(it.session_id, st, me);
    end if;
  end if;

  update ticket_review_items set decision = d, note = nullif(trim(coalesce(p_note, '')), ''),
         decided_by = me, decided_at = now()
   where id = p_item;

  label := case d when 'applicable' then 'Marked applicable' when 'not_applicable' then 'Marked not applicable'
                  when 'impacted' then 'Verified, impacted' when 'needs_review' then 'Flagged needs review'
                  when 'approved' then 'Approved' when 'rejected' then 'Rejected'
                  when 'planned' then 'Test ticked as planned' else 'Test unticked' end;
  if d is distinct from it.decision or nullif(trim(coalesce(p_note, '')), '') is distinct from it.note then
    perform review_log(it.session_id, 'human', me, st,
      label || case when it.origin = 'ai' and it.kind in ('analysis', 'scope') then ' (AI proposal)' else '' end,
      it.code || ' · ' || left(it.title, 140) || coalesce(' — ' || nullif(trim(p_note), ''), ''));
  end if;
  update ticket_review_sessions set updated_at = now() where id = it.session_id;
end $$;

-- Reviewer adds a test the AI missed (stage 4).
create or replace function public.review_add_test(p_session text, p_title text, p_detail text default null)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions := review_lock(p_session); me text := review_me(); n int; iid text;
begin
  if s.stage < 4 then raise exception 'Testing is not unlocked yet'; end if;
  if coalesce(trim(p_title), '') = '' then raise exception 'Name the test'; end if;
  if s.stage > 4 then perform review_reopen(p_session, 4::smallint, me); end if;
  select count(*) into n from ticket_review_items where session_id = p_session and kind = 'test';
  insert into ticket_review_items (session_id, kind, code, title, body, area, origin, sort)
  values (p_session, 'test', 'T' || (n + 1), trim(p_title), nullif(trim(coalesce(p_detail, '')), ''),
          'Added by reviewer', 'human', 1000 + n)
  returning id into iid;
  perform review_log(p_session, 'human', me, 4::smallint, 'Test added', trim(p_title));
  return iid;
end $$;

create or replace function public.review_set_context(p_session text, p_context text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions := review_lock(p_session); me text := review_me();
begin
  if s.stage < 4 then raise exception 'Testing is not unlocked yet'; end if;
  if nullif(trim(coalesce(p_context, '')), '') is not distinct from s.regression_context then return; end if;
  if s.stage > 4 then perform review_reopen(p_session, 4::smallint, me); end if;
  update ticket_review_sessions set regression_context = nullif(trim(coalesce(p_context, '')), ''), updated_at = now()
   where id = p_session;
  perform review_log(p_session, 'human', me, 4::smallint, 'Regression context updated', left(p_context, 300));
end $$;

-- Submit a stage: the gate, checked here ----------------------------------------------------

create or replace function public.review_submit(p_session text, p_stage smallint)
returns smallint language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions := review_lock(p_session); me text := review_me(); bad int; ok int;
        nxt text;
begin
  if p_stage <> s.stage or (p_stage = 2 and s.scope_submitted_at is not null) then
    raise exception 'Stage % is not the open stage', p_stage; end if;
  if p_stage = 1 then
    if not exists (select 1 from ticket_review_items where session_id = p_session and kind = 'analysis' and not superseded)
      then raise exception 'No analyses to decide yet'; end if;
    select count(*) filter (where decision is null), count(*) filter (where decision = 'applicable')
      into bad, ok from ticket_review_items where session_id = p_session and kind = 'analysis' and not superseded;
    if bad > 0 then raise exception '% analyses still need a decision', bad; end if;
    if ok = 0 then raise exception 'Mark at least one analysis applicable (or start a new review with more context)'; end if;
    nxt := 'scope';
  elsif p_stage = 2 then
    select count(*) into bad from ticket_review_items
     where session_id = p_session and kind = 'scope' and not superseded and (decision is null or decision = 'needs_review');
    if bad > 0 then raise exception '% scope rows are undecided or on Needs review', bad; end if;
    if not exists (select 1 from ticket_review_items where session_id = p_session and kind = 'scope' and not superseded)
      then raise exception 'No scope rows to decide yet'; end if;
    nxt := 'change';
  elsif p_stage = 3 then
    select count(*) filter (where decision is null), count(*) filter (where decision = 'approved')
      into bad, ok from ticket_review_items where session_id = p_session and kind = 'change' and not superseded;
    if bad > 0 then raise exception '% changes still need a decision', bad; end if;
    if ok = 0 then raise exception 'Approve at least one change to go on to testing'; end if;
    nxt := 'test';
  elsif p_stage = 4 then
    select count(*) filter (where decision is null), count(*) into bad, ok
      from ticket_review_items where session_id = p_session and kind = 'test' and not superseded;
    if ok = 0 then raise exception 'No tests in the checklist'; end if;
    if bad > 0 then raise exception '% tests are not ticked as planned', bad; end if;
    if coalesce(trim(s.regression_context), '') = '' then
      raise exception 'Add the regression scope and context before going on'; end if;
  elsif p_stage = 5 then
    if s.deploy_status <> 'succeeded' then raise exception 'Record a successful sandbox deployment first'; end if;
    nxt := 'document';
  else
    raise exception 'Stage 6 has no submit; generate the design document';
  end if;

  if p_stage = 2 then
    update ticket_review_sessions set scope_submitted_at = now(), stage = 3, generating = nxt,
           generating_since = now(), error = null, updated_at = now() where id = p_session;
  else
    update ticket_review_sessions set stage = p_stage + 1, generating = nxt,
           generating_since = case when nxt is null then null else now() end, error = null, updated_at = now()
     where id = p_session;
  end if;
  perform review_log(p_session, 'human', me, p_stage,
    case p_stage when 1 then 'Root-cause analyses confirmed' when 2 then 'Impact assessment submitted'
                 when 3 then 'Proposed changes decided' when 4 then 'Test plan confirmed'
                 else 'Sandbox deployment confirmed' end, null);
  return p_stage + 1;
end $$;

-- Stage 5: record the sandbox deployment (the Cockpit does not deploy) --------------------

create or replace function public.review_record_deploy(p_session text, p_target text, p_status text,
                                                       p_ref text default null, p_log text default null)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions := review_lock(p_session); me text := review_me();
begin
  if s.stage < 5 then raise exception 'Deployment is not unlocked yet'; end if;
  if p_status not in ('succeeded', 'failed') then raise exception 'Status must be succeeded or failed'; end if;
  if coalesce(trim(p_target), '') = '' then raise exception 'Name the target sandbox'; end if;
  if p_target ~* '(^|[^a-z])(prod|production)([^a-z]|$)' then
    raise exception 'This step records a sandbox deployment only. Production needs the approver.'; end if;
  if s.stage > 5 then perform review_reopen(p_session, 5::smallint, me); end if;
  update ticket_review_sessions set deploy_target = trim(p_target), deploy_status = p_status,
         deploy_ref = nullif(trim(coalesce(p_ref, '')), ''), deploy_log = nullif(left(coalesce(p_log, ''), 20000), ''),
         deployed_by = me, deployed_at = now(), updated_at = now()
   where id = p_session;
  perform review_log(p_session, 'human', me, 5::smallint,
    case p_status when 'succeeded' then 'Sandbox deployment recorded: succeeded' else 'Sandbox deployment recorded: failed' end,
    concat_ws(' · ', trim(p_target), nullif(trim(coalesce(p_ref, '')), '')));
end $$;

-- Only the named approver, never the reviewer, unlocks production.
create or replace function public.review_approve_production(p_session text, p_ref text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; me text := review_me();
begin
  if me is null then raise exception 'Sign in as an authorised user'; end if;
  select * into s from ticket_review_sessions where id = p_session for update;
  if not found then raise exception 'Review not found'; end if;
  if s.status = 'archived' then raise exception 'This review is archived'; end if;
  if s.approver_email is null then raise exception 'No production approver is named on this review'; end if;
  if lower(s.approver_email) <> me then raise exception 'Only the approver (%) can unlock production', s.approver_email; end if;
  if me = lower(s.reviewer_email) then raise exception 'The reviewer cannot approve their own change for production'; end if;
  if s.stage < 6 or s.deploy_status <> 'succeeded' then
    raise exception 'Production can be approved only after a successful sandbox deployment'; end if;
  if coalesce(trim(p_ref), '') = '' then raise exception 'Give the change approval reference (CAB or client sign-off)'; end if;
  update ticket_review_sessions set prod_status = 'approved', prod_approved_by = me, prod_approved_at = now(),
         prod_ref = trim(p_ref), updated_at = now() where id = p_session;
  perform review_log(p_session, 'human', me, 5::smallint, 'Production promotion approved', trim(p_ref));
end $$;

-- Retry an AI step that failed.
create or replace function public.review_retry(p_session text)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; me text := review_me(); k text;
begin
  if me is null then raise exception 'Sign in as an authorised user'; end if;
  select * into s from ticket_review_sessions where id = p_session for update;
  if s.status <> 'open' then raise exception 'This review is closed'; end if;
  if s.generating is not null and s.generating_since > now() - interval '10 minutes' then
    raise exception 'The AI is still working on this stage'; end if;
  k := case s.stage when 1 then 'analysis' when 2 then 'scope' when 3 then 'change'
                    when 4 then 'test' when 6 then 'document' end;
  if k is null then raise exception 'Nothing to retry'; end if;
  update ticket_review_sessions set generating = k, generating_since = now(), error = null, updated_at = now()
   where id = p_session;
  return k;
end $$;

-- Ask the AI for the design document again (new version) after stage 6 is reached.
create or replace function public.review_request_document(p_session text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions := review_lock(p_session); me text := review_me();
begin
  if s.stage < 6 then raise exception 'Finish deployment first'; end if;
  update ticket_review_sessions set generating = 'document', generating_since = now(), error = null, updated_at = now()
   where id = p_session;
  perform review_log(p_session, 'human', me, 6::smallint, 'New design document version requested', null);
end $$;

-- Written by the edge function only (service role) ------------------------------------------

create or replace function public.review_ai_put(p_session text, p_kind text, p_items jsonb,
                                                p_session_patch jsonb default '{}'::jsonb,
                                                p_model text default null, p_usage jsonb default null)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; x jsonb; i int := 0; n int;
begin
  select * into s from ticket_review_sessions where id = p_session for update;
  if not found then raise exception 'Review not found'; end if;
  if s.generating is distinct from p_kind then raise exception 'Not waiting for % (waiting for %)', p_kind, s.generating; end if;
  if p_kind in ('analysis', 'scope', 'change', 'test') then
    -- a rerun replaces earlier AI proposals of this kind
    update ticket_review_items set superseded = true
     where session_id = p_session and kind = p_kind and origin = 'ai' and not superseded;
    select count(*) into n from ticket_review_items where session_id = p_session and kind = p_kind;
    for x in select * from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) loop
      i := i + 1;
      insert into ticket_review_items (session_id, kind, code, title, body, area, severity, confidence,
                                       effort_hours, source_codes, origin, ai_suggestion, sort)
      values (p_session, p_kind,
              'new',
              left(coalesce(x ->> 'title', '(untitled)'), 300), x ->> 'body', x ->> 'area', x ->> 'severity',
              nullif(x ->> 'confidence', '')::int, nullif(x ->> 'effort_hours', '')::numeric,
              coalesce(array(select jsonb_array_elements_text(x -> 'source_codes')), '{}'),
              'ai', x, i);
    end loop;
    -- codes: A1.., S1.., C1.., T1.. counted across reruns so they stay unique
    update ticket_review_items t set code = (case p_kind when 'analysis' then 'A' when 'scope' then 'S'
                                                         when 'change' then 'C' else 'T' end) || (n + t.sort)
     where t.session_id = p_session and t.kind = p_kind and t.origin = 'ai' and t.code = 'new';
  end if;
  update ticket_review_sessions set
    symptom_md = coalesce(p_session_patch ->> 'symptom_md', symptom_md),
    impact_md = coalesce(p_session_patch ->> 'impact_md', impact_md),
    kb_matches = coalesce(p_session_patch -> 'kb_matches', kb_matches),
    regression_context = coalesce(regression_context, p_session_patch ->> 'regression_context'),
    generating = null, generating_since = null, error = null,
    model = coalesce(p_model, model),
    usage = case when p_usage is null then usage else jsonb_build_object(
      'input_tokens', coalesce((usage ->> 'input_tokens')::bigint, 0) + coalesce((p_usage ->> 'input_tokens')::bigint, 0),
      'output_tokens', coalesce((usage ->> 'output_tokens')::bigint, 0) + coalesce((p_usage ->> 'output_tokens')::bigint, 0)) end,
    updated_at = now()
   where id = p_session;
  perform review_log(p_session, 'ai', coalesce(p_model, 'AI'), review_stage_of(p_kind),
    case p_kind when 'analysis' then 'Proposed symptom, impact and top root-cause analyses'
                when 'scope' then 'Proposed the scope and impact rows'
                when 'change' then 'Proposed changes from the verified items'
                when 'test' then 'Proposed the testing checklist'
                else 'Wrote the knowledge base fields' end,
    case when p_kind = 'document' then null else jsonb_array_length(coalesce(p_items, '[]'::jsonb)) || ' items' end);
end $$;
revoke all on function public.review_ai_put(text, text, jsonb, jsonb, text, jsonb) from public, anon, authenticated;
grant execute on function public.review_ai_put(text, text, jsonb, jsonb, text, jsonb) to service_role;

create or replace function public.review_ai_error(p_session text, p_error text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update ticket_review_sessions set error = left(p_error, 1000), generating = null, generating_since = null,
         updated_at = now() where id = p_session;
  perform review_log(p_session, 'system', 'Cockpit',
    (select stage from ticket_review_sessions where id = p_session), 'AI step failed', left(p_error, 300));
end $$;
revoke all on function public.review_ai_error(text, text) from public, anon, authenticated;
grant execute on function public.review_ai_error(text, text) to service_role;

create or replace function public.review_ai_file_doc(p_session text, p_doc_md text, p_kb jsonb, p_by text,
                                                     p_model text default null, p_usage jsonb default null)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; v int; did text; t tickets;
begin
  select * into s from ticket_review_sessions where id = p_session for update;
  if s.generating is distinct from 'document' then raise exception 'Not waiting for a document'; end if;
  select * into t from tickets where id = s.ticket_id;
  select coalesce(max(version), 0) + 1 into v from ticket_review_docs where session_id = p_session;
  insert into ticket_review_docs (session_id, version, doc_md, created_by) values (p_session, v, p_doc_md, p_by)
  returning id into did;
  insert into review_kb_entries (session_id, doc_id, ticket_id, ticket_number, account, title, pattern, signature,
                                 check_first, root_cause, ruled_out, tags, created_by)
  values (p_session, did, s.ticket_id, t.ticket_number::text, t.account, t.subject, p_kb ->> 'pattern', p_kb ->> 'signature',
          p_kb ->> 'check_first', p_kb ->> 'root_cause', p_kb ->> 'ruled_out',
          coalesce(array(select lower(jsonb_array_elements_text(p_kb -> 'tags'))), '{}'), p_by);
  perform review_ai_put(p_session, 'document', '[]'::jsonb, '{}'::jsonb, p_model, p_usage);
  perform review_log(p_session, 'system', 'Cockpit', 6::smallint,
    'Design document v' || v || ' generated and filed in the knowledge base', null);
  return did;
end $$;
revoke all on function public.review_ai_file_doc(text, text, jsonb, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.review_ai_file_doc(text, text, jsonb, text, text, jsonb) to service_role;

do $$
declare f text;
begin
  foreach f in array array['review_start(text,text)', 'review_set_people(text,text,text)',
    'review_decide(text,text,text)', 'review_add_test(text,text,text)', 'review_set_context(text,text)',
    'review_submit(text,smallint)', 'review_record_deploy(text,text,text,text,text)',
    'review_approve_production(text,text)', 'review_retry(text)', 'review_request_document(text)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
revoke all on function public.review_me() from public, anon;
grant execute on function public.review_me() to authenticated;

-- Audit trail: add the review's events ----------------------------------------------------

create or replace function public.ticket_audit_trail(p_ticket_id text)
returns table (at timestamptz, actor_type text, actor text, on_behalf_of text, area text, action text, detail text)
language sql stable security definer set search_path = public, pg_temp
as $$
  with me as (select is_authorized_user() as ok)
  select * from (
    select t.created_at, case when t.source ilike '%email%' or t.sender_email is not null then 'client' else 'system' end,
           coalesce(t.sender_email, t.source, 'system'), null::text, 'Ticket', 'Ticket created',
           concat_ws(' · ', 'via ' || t.source, t.subject)
      from tickets t where t.id = p_ticket_id

    union all
    select a.ts, case when a.user_email is null then 'system' else 'person' end,
           coalesce(a.user_email, 'system (sync or automation)'), null, 'Ticket',
           case a.op when 'UPDATE' then 'Changed ' || array_to_string(a.changed_fields, ', ')
                     when 'DELETE' then 'Deleted' else 'Created' end,
           (select string_agg(format('%s: %s → %s', f,
                     coalesce(left(a.old_data ->> f, 80), '—'), coalesce(left(a.new_data ->> f, 80), '—')), '; ')
              from unnest(a.changed_fields) f)
      from audit_log a
     where a.table_name = 'tickets' and a.record_id = p_ticket_id and a.op = 'UPDATE'

    union all
    select a.ts, case when a.user_email is null then 'system' else 'person' end,
           coalesce(a.user_email, 'system'), null,
           case a.table_name when 'ticket_time_entries' then 'Hours' else 'Attachment' end,
           case a.table_name when 'ticket_time_entries' then 'Removed ' || (a.old_data ->> 'hours') || 'h'
                else 'Removed file' end,
           coalesce(a.old_data ->> 'file_name', left(a.old_data ->> 'notes', 160))
      from audit_log a
     where a.table_name in ('ticket_time_entries', 'ticket_attachments') and a.op = 'DELETE'
       and a.old_data ->> 'ticket_id' = p_ticket_id

    union all
    select m.received_at,
           case m.direction when 'inbound' then 'client' when 'system' then 'system'
                else case when m.created_by is null then 'system' else 'person' end end,
           case when m.direction = 'system' then 'system'
                else coalesce(case when m.direction = 'inbound' then m.from_email end, m.created_by, m.from_email, 'system') end,
           null,
           case m.direction when 'internal_note' then 'Note' when 'system' then 'Ticket' else 'Email' end,
           case m.direction when 'inbound' then 'Email received' when 'outbound' then 'Email sent'
                when 'internal_note' then 'Internal note added' else 'System message' end,
           left(coalesce(m.subject, m.body_text, ''), 160)
      from ticket_messages m where m.ticket_id = p_ticket_id

    union all
    select e.created_at, 'person', e.user_email, null, 'Hours',
           'Logged ' || e.hours || 'h', left(e.notes, 160)
      from ticket_time_entries e where e.ticket_id = p_ticket_id

    union all
    select x.created_at, case when x.created_by is null then 'system' else 'person' end,
           coalesce(x.created_by, 'email sync'), null, 'Attachment', 'File attached', x.file_name
      from ticket_attachments x where x.ticket_id = p_ticket_id and not x.is_inline

    union all
    select i.created_at, 'agent', coalesce(i.skill_name, 'adlc-incident') || ' · ' || coalesce(i.model, 'model'),
           i.created_by, 'Incident analysis', 'Diagnosis written', null
      from ticket_incident_analyses i where i.ticket_id = p_ticket_id
    union all
    select i.accepted_at, 'person', i.accepted_by, null, 'Incident analysis', 'Diagnosis accepted', null
      from ticket_incident_analyses i where i.ticket_id = p_ticket_id and i.accepted_at is not null

    union all
    select o.created_at, 'agent', 'org deep dive · ' || coalesce(o.model, 'model'), o.created_by,
           'Org deep dive', 'Analysis of the Salesforce org ' || o.status,
           concat_ws(' · ', o.org_name, o.sf_username, left(o.error, 120))
      from ticket_org_analyses o where o.ticket_id = p_ticket_id

    union all
    select f.created_at, 'agent', coalesce(f.skill_name, 'adlc-incident-review') || ' · ' || coalesce(f.model, 'model'),
           f.created_by, 'Independent code review', 'Fix reviewed (revision ' || f.revision || ')',
           case when f.blocking then 'Blocking findings' else 'No blocking findings' end
      from ticket_fix_reviews f where f.ticket_id = p_ticket_id

    union all
    select ev.created_at,
           case ev.actor_type when 'ai' then 'agent' when 'human' then 'person' else 'system' end,
           coalesce(ev.actor, case ev.actor_type when 'ai' then 'ADLC engine' else 'ADLC worker' end),
           case when ev.actor_type = 'ai' then d.created_by end,
           'Deep dive from code',
           (case ev.kind when 'report' then 'Email sent' when 'code_check' then 'Code compared'
                 when 'readiness' then 'Readiness checked' when 'context' then 'Context or owners changed'
                 when 'gate' then case when ev.actor_type = 'human' then 'Gate decision' else 'Decision recorded by the engine' end
                 when 'scope' then 'Scope set' when 'impact' then 'Impact analysed'
                 when 'investigation' then 'Code investigated' when 'design' then 'Fix approach designed'
                 when 'error' then 'Step failed' else initcap(replace(ev.kind, '_', ' ')) end)
           || case ev.role when 'ba' then ' (BA)' when 'architect' then ' (architect / tech lead)'
                           when 'developer' then ' (developer)' else '' end,
           left(split_part(coalesce(ev.body_md, ''), E'\n', 1), 200)
      from ticket_code_dive_events ev join ticket_code_dives d on d.id = ev.dive_id
     where d.ticket_id = p_ticket_id

    union all
    -- Review Fix checklist: every AI proposal and human decision
    select rv.at,
           case rv.actor_type when 'ai' then 'agent' when 'human' then 'person' else 'system' end,
           coalesce(rv.actor, 'Cockpit'),
           case when rv.actor_type = 'ai' then s.reviewer_email end,
           'Review fix',
           rv.action || coalesce(' (stage ' || rv.stage || ')', ''),
           left(rv.detail, 200)
      from ticket_review_events rv join ticket_review_sessions s on s.id = rv.session_id
     where s.ticket_id = p_ticket_id
  ) rows(at, actor_type, actor, on_behalf_of, area, action, detail)
  where (select ok from me) and at is not null
  order by at desc;
$$;
revoke all on function public.ticket_audit_trail(text) from public, anon;
grant execute on function public.ticket_audit_trail(text) to authenticated;
