-- 054_ticket_code_deep_dive.sql
-- "Deep Dive from code" on a Concierge ticket: the ADLC engine reads the client's code (an
-- attached zip or a repository, never the org) through gates that people decide.
--
-- Stages:  code_check -> readiness -> ba_gate -> scope -> analysis -> architect_gate -> developer
-- The ADLC engine runs in a hosted worker (workers/adlc-deep-dive). The browser never runs a step:
-- it records what a person asked for (pending_action) and the worker picks it up. A gate is
-- decided only by the person assigned to it, checked here on the server; the worker applies
-- only decisions recorded here.
--
-- ticket_code_dives        one row per deep dive on a ticket (its current state)
-- ticket_code_dive_events  everything that happened, in order: what the AI produced, what a
--                          person decided or added, with who and in which role

-- Repository links and default gate owners -----------------------------------------------
alter table public.concierge_accounts
  add column if not exists code_repo_url text,
  add column if not exists code_repo_branch text,
  add column if not exists dd_ba_email text,
  add column if not exists dd_architect_email text,
  add column if not exists dd_developer_email text;

alter table public.delivery_projects
  add column if not exists code_repo_url text,
  add column if not exists code_repo_branch text;

-- The deep dive ---------------------------------------------------------------------------
create table if not exists public.ticket_code_dives (
  id text primary key default gen_random_uuid()::text,
  ticket_id text not null references public.tickets(id) on delete cascade,
  stage text not null default 'code_check'
    check (stage in ('code_check', 'readiness', 'ba_gate', 'scope', 'analysis',
                     'architect_gate', 'developer', 'rejected', 'error')),
  -- what the worker must do next; null when the dive waits for a person
  pending_action text check (pending_action in
    ('start', 'rerun_readiness', 'apply_ba', 'analyse', 'rerun_design', 'apply_architect')),
  action_payload jsonb not null default '{}'::jsonb,
  claimed_at timestamptz,
  progress text,
  error text,
  -- code sources
  incident_attachment_id text references public.ticket_attachments(id) on delete set null,
  incident_repo_url text,
  incident_repo_branch text,
  project_repo_url text,
  project_repo_branch text,
  code_source text check (code_source in ('incident_zip', 'incident_repo', 'project_repo')),
  incident_fingerprint text,         -- git tree hash of the incident's code
  project_fingerprint text,          -- git tree hash of the project's code
  code_same boolean,
  code_diff_files integer,
  code_summary text,
  -- people
  ba_email text,
  architect_email text,
  developer_email text,
  -- the architect / tech lead's scope for the impact analysis
  scope_objects text[] not null default '{}',
  scope_components text[] not null default '{}',
  -- the engine's run
  adlc_run_id text,
  readiness_verdict text,
  result_md text,                    -- latest summary shown on the ticket
  cost_usd numeric,
  version integer not null default 1,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ticket_code_dives_ticket_idx on public.ticket_code_dives (ticket_id, created_at desc);
create index if not exists ticket_code_dives_pending_idx on public.ticket_code_dives (pending_action) where pending_action is not null;

create table if not exists public.ticket_code_dive_events (
  id text primary key default gen_random_uuid()::text,
  dive_id text not null references public.ticket_code_dives(id) on delete cascade,
  version integer not null default 1,
  kind text not null check (kind in ('code_check', 'readiness', 'context', 'gate', 'scope',
                                      'impact', 'investigation', 'design', 'report', 'error')),
  actor_type text not null check (actor_type in ('ai', 'human', 'system')),
  actor text,                        -- an email for a person, a model id for the AI
  role text check (role in ('ba', 'architect', 'developer', 'worker')),
  body_md text,
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists ticket_code_dive_events_dive_idx on public.ticket_code_dive_events (dive_id, created_at);

-- Read for authorized users; every change goes through the functions below (or the worker on
-- the service role), so a gate cannot be decided by writing a row.
alter table public.ticket_code_dives enable row level security;
alter table public.ticket_code_dive_events enable row level security;
drop policy if exists "Authorized users read" on public.ticket_code_dives;
create policy "Authorized users read" on public.ticket_code_dives for select to authenticated
  using (is_authorized_user());
drop policy if exists "Authorized users read" on public.ticket_code_dive_events;
create policy "Authorized users read" on public.ticket_code_dive_events for select to authenticated
  using (is_authorized_user());
revoke all on public.ticket_code_dives from anon, authenticated;
revoke all on public.ticket_code_dive_events from anon, authenticated;
grant select on public.ticket_code_dives to authenticated;
grant select on public.ticket_code_dive_events to authenticated;

-- Functions --------------------------------------------------------------------------------

-- Start a deep dive on a ticket. Owners default to the account's; any can be given here.
create or replace function public.code_dive_start(
  p_ticket_id text, p_attachment_id text default null,
  p_repo_url text default null, p_repo_branch text default null,
  p_ba_email text default null, p_architect_email text default null, p_developer_email text default null)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_ticket record; v_acc record; v_id text; v_me text := current_user_email();
begin
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_ticket from tickets where id = p_ticket_id;
  if not found then raise exception 'ticket not found'; end if;
  if p_attachment_id is null and coalesce(trim(p_repo_url), '') = '' then
    raise exception 'attach the code as a zip or give its repository';
  end if;
  if p_attachment_id is not null and not exists
     (select 1 from ticket_attachments where id = p_attachment_id and ticket_id = p_ticket_id) then
    raise exception 'that attachment is not on this ticket';
  end if;
  if exists (select 1 from ticket_code_dives where ticket_id = p_ticket_id
             and stage not in ('developer', 'rejected', 'error')) then
    raise exception 'a deep dive is already open on this ticket';
  end if;
  select * into v_acc from concierge_accounts
   where lower(trim(name)) = lower(trim(coalesce(v_ticket.account, ''))) limit 1;
  insert into ticket_code_dives (ticket_id, pending_action, incident_attachment_id,
      incident_repo_url, incident_repo_branch, project_repo_url, project_repo_branch,
      ba_email, architect_email, developer_email, created_by)
  values (p_ticket_id, 'start', p_attachment_id,
      nullif(trim(p_repo_url), ''), nullif(trim(p_repo_branch), ''),
      v_acc.code_repo_url, v_acc.code_repo_branch,
      lower(coalesce(nullif(trim(p_ba_email), ''), v_acc.dd_ba_email)),
      lower(coalesce(nullif(trim(p_architect_email), ''), v_acc.dd_architect_email)),
      lower(coalesce(nullif(trim(p_developer_email), ''), v_acc.dd_developer_email)),
      v_me)
  returning id into v_id;
  if (select ba_email from ticket_code_dives where id = v_id) is null
     or (select architect_email from ticket_code_dives where id = v_id) is null then
    raise exception 'name the BA and the architect / tech lead (or set them on the account)';
  end if;
  return v_id;
end $$;

-- Change who holds a role on an open deep dive (any authorized user; recorded).
create or replace function public.code_dive_set_owners(
  p_dive_id text, p_ba_email text, p_architect_email text, p_developer_email text)
returns void language plpgsql security definer set search_path = public as $$
declare v_me text := current_user_email();
begin
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  update ticket_code_dives set
    ba_email = lower(coalesce(nullif(trim(p_ba_email), ''), ba_email)),
    architect_email = lower(coalesce(nullif(trim(p_architect_email), ''), architect_email)),
    developer_email = lower(coalesce(nullif(trim(p_developer_email), ''), developer_email)),
    updated_at = now()
  where id = p_dive_id;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, body_md)
  select id, version, 'context', 'human', v_me,
         format('Owners set: BA %s, architect / tech lead %s, developer %s',
                ba_email, architect_email, coalesce(developer_email, '—'))
  from ticket_code_dives where id = p_dive_id;
end $$;

-- The person whose gate is open: 'ba' at ba_gate, 'architect' at scope or architect_gate.
create or replace function public.code_dive_open_role(p_dive_id text)
returns text language sql stable security definer set search_path = public as $$
  select case
    when stage = 'ba_gate' and lower(ba_email) = current_user_email() then 'ba'
    when stage in ('scope', 'architect_gate') and lower(architect_email) = current_user_email() then 'architect'
    else null end
  from ticket_code_dives where id = p_dive_id and pending_action is null;
$$;

-- Approve or reject the open gate. Only its owner can; the worker applies it to the engine.
create or replace function public.code_dive_decide(p_dive_id text, p_approve boolean, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_role text := code_dive_open_role(p_dive_id); v_dive record;
begin
  if v_role is null then raise exception 'this gate is not yours to decide, or it is not waiting'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if v_role = 'architect' and v_dive.stage <> 'architect_gate' then
    raise exception 'the analysis has not run yet: give the scope first';
  end if;
  if not p_approve and coalesce(trim(p_note), '') = '' then
    raise exception 'say why you reject it';
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version, 'gate', 'human', current_user_email(), v_role,
          case when p_approve then 'Approved' else 'Rejected: ' || p_note end,
          jsonb_build_object('approve', p_approve, 'note', p_note));
  update ticket_code_dives set
    pending_action = case when v_role = 'ba' then 'apply_ba' else 'apply_architect' end,
    action_payload = jsonb_build_object('approve', p_approve, 'note', p_note, 'by', current_user_email()),
    updated_at = now()
  where id = p_dive_id;
end $$;

-- Add context (or replace it) and rerun the step: readiness for the BA, the design for the
-- architect / tech lead. Each context is kept against the version it changed.
create or replace function public.code_dive_add_context(p_dive_id text, p_text text, p_replace boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare v_role text := code_dive_open_role(p_dive_id); v_dive record;
begin
  if v_role is null then raise exception 'this step is not yours, or it is not waiting'; end if;
  if coalesce(trim(p_text), '') = '' then raise exception 'write the context first'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if v_role = 'architect' and v_dive.stage <> 'architect_gate' then
    raise exception 'run the analysis first: give the scope';
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'context', 'human', current_user_email(), v_role, p_text,
          jsonb_build_object('replace', p_replace));
  update ticket_code_dives set
    pending_action = case when v_role = 'ba' then 'rerun_readiness' else 'rerun_design' end,
    action_payload = jsonb_build_object('text', p_text, 'replace', p_replace, 'by', current_user_email()),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;

-- The architect / tech lead names what the incident touches, and the analysis runs.
create or replace function public.code_dive_set_scope(p_dive_id text, p_objects text[], p_components text[])
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'scope' or v_dive.pending_action is not null
     or lower(v_dive.architect_email) <> current_user_email() then
    raise exception 'only the architect / tech lead can set the scope, after the BA has approved';
  end if;
  if coalesce(array_length(p_objects, 1), 0) + coalesce(array_length(p_components, 1), 0) = 0 then
    raise exception 'name at least one object, field, class or screen';
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version, 'scope', 'human', current_user_email(), 'architect',
          'Scope: ' || array_to_string(p_objects || p_components, ', '),
          jsonb_build_object('objects', p_objects, 'components', p_components));
  update ticket_code_dives set scope_objects = p_objects, scope_components = p_components,
    pending_action = 'analyse', action_payload = '{}'::jsonb, updated_at = now()
  where id = p_dive_id;
end $$;

-- Account defaults: repository and gate owners (any authorized user).
create or replace function public.code_dive_set_account_defaults(
  p_account_name text, p_repo_url text, p_repo_branch text,
  p_ba_email text, p_architect_email text, p_developer_email text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  update concierge_accounts set
    code_repo_url = nullif(trim(p_repo_url), ''), code_repo_branch = nullif(trim(p_repo_branch), ''),
    dd_ba_email = lower(nullif(trim(p_ba_email), '')),
    dd_architect_email = lower(nullif(trim(p_architect_email), '')),
    dd_developer_email = lower(nullif(trim(p_developer_email), ''))
  where lower(trim(name)) = lower(trim(p_account_name));
  if not found then raise exception 'no Concierge account named %', p_account_name; end if;
end $$;

-- The worker takes one pending deep dive (service role only).
create or replace function public.code_dive_claim()
returns setof public.ticket_code_dives language plpgsql security definer set search_path = public as $$
begin
  return query
  update ticket_code_dives d set claimed_at = now(), updated_at = now()
  where d.id = (select id from ticket_code_dives
                where pending_action is not null
                  and (claimed_at is null or claimed_at < now() - interval '20 minutes')
                order by updated_at for update skip locked limit 1)
  returning d.*;
end $$;

revoke all on function public.code_dive_claim() from public, anon, authenticated;
revoke all on function public.code_dive_open_role(text) from public, anon;
grant execute on function public.code_dive_start(text, text, text, text, text, text, text) to authenticated;
grant execute on function public.code_dive_set_owners(text, text, text, text) to authenticated;
grant execute on function public.code_dive_open_role(text) to authenticated;
grant execute on function public.code_dive_decide(text, boolean, text) to authenticated;
grant execute on function public.code_dive_add_context(text, text, boolean) to authenticated;
grant execute on function public.code_dive_set_scope(text, text[], text[]) to authenticated;
grant execute on function public.code_dive_set_account_defaults(text, text, text, text, text, text) to authenticated;
