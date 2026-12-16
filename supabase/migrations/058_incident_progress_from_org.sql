-- 058_incident_progress_from_org.sql
-- Incident progress started from the "Deep Dive Analysis" (the client's Salesforce org), as well as
-- from the "Deep Dive from code".
--
-- A deep dive now has a source:
--   code  the ADLC engine reads the client's code through the hosted worker (unchanged)
--   org   the Deep Dive Analysis of the client's org (concierge-org-deep-dive) is the analysis.
--         The worker never touches it: the ADLC engine needs code. Each gate is applied here, in
--         the cockpit only, by the person assigned to it, and is labelled that way.
--
-- An org deep dive follows the same stages as one from code:
--   code_check      the org analysis is running (org_analysis_id); when it ends the dive moves on
--   ba_gate         the BA reads the org analysis: approve, reject, or add context and rerun it
--   scope           the architect / tech lead takes the org analysis (or reruns it with a scope)
--   architect_gate  the architect / tech lead decides the fix approach
--   developer       handed to the developer
-- "Add context and rerun" starts a new org analysis with the saved login (from the browser) and
-- links it here with code_dive_org_rerun; the dive returns to the gate it came from when it ends.
-- A trigger on ticket_org_analyses moves the dive when its analysis finishes or fails.

alter table public.ticket_code_dives
  add column if not exists source text not null default 'code',
  add column if not exists org_analysis_id text references public.ticket_org_analyses(id) on delete set null;
alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_source_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_source_check check (source in ('code', 'org'));
create index if not exists ticket_code_dives_org_analysis_idx on public.ticket_code_dives (org_analysis_id)
  where org_analysis_id is not null;

-- Move an org deep dive on when its org analysis has ended. Internal: called by the trigger and
-- by the functions below, never by a person.
create or replace function public.code_dive_org_sync(p_dive_id text)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record; v_run record; v_back text; v_by text;
begin
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.source <> 'org' or v_dive.stage <> 'code_check' or v_dive.error is not null then return; end if;
  select * into v_run from ticket_org_analyses where id = v_dive.org_analysis_id;
  if not found then
    update ticket_code_dives set error = 'The org analysis behind this deep dive no longer exists. Run it again.',
      progress = null, updated_at = now() where id = p_dive_id;
    return;
  end if;
  if v_run.status = 'running' then return; end if;

  if v_run.status = 'error' or coalesce(trim(v_run.analysis_md), '') = '' then
    update ticket_code_dives set
      error = 'The org analysis failed: ' || coalesce(v_run.error, 'no analysis was written'),
      progress = null, updated_at = now()
    where id = p_dive_id;
    insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, body_md, data)
    values (p_dive_id, v_dive.version, 'error', 'system', 'cockpit',
            'The org analysis failed: ' || coalesce(v_run.error, 'no analysis was written'),
            jsonb_build_object('org_analysis_id', v_run.id));
    return;
  end if;

  v_back := coalesce(v_dive.action_payload ->> 'org_return', 'ba_gate');
  v_by := coalesce(v_dive.action_payload ->> 'by', v_dive.created_by);
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, body_md, data)
  values (p_dive_id, v_dive.version, 'investigation', 'ai', coalesce(v_run.model, 'claude'),
          left(v_run.analysis_md, 30000),
          jsonb_build_object('org_analysis_id', v_run.id, 'org_name', v_run.org_name,
                             'source', 'org', 'reads', jsonb_array_length(coalesce(v_run.tool_log, '[]'::jsonb))));
  update ticket_code_dives set
    stage = v_back, result_md = v_run.analysis_md, progress = null, error = null,
    action_payload = '{}'::jsonb,
    -- at the architect / tech lead gate the org analysis is the design, decided in the cockpit only
    imported_analysis_id = case when v_back = 'architect_gate' then v_run.id end,
    imported_run_id = null,
    imported_saved_at = case when v_back = 'architect_gate' then v_run.created_at end,
    imported_by = case when v_back = 'architect_gate' then v_by end,
    updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_org_sync(text) from public, anon, authenticated;

create or replace function public.code_dive_org_run_ended()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_id text;
begin
  for v_id in select id from ticket_code_dives
              where org_analysis_id = new.id and source = 'org' and stage = 'code_check' loop
    perform code_dive_org_sync(v_id);
  end loop;
  return new;
end $$;
revoke all on function public.code_dive_org_run_ended() from public, anon, authenticated;
drop trigger if exists ticket_org_analyses_dive_sync on public.ticket_org_analyses;
create trigger ticket_org_analyses_dive_sync after update of status on public.ticket_org_analyses
  for each row when (new.status is distinct from old.status and new.status in ('done', 'error'))
  execute function public.code_dive_org_run_ended();

-- Start incident progress from a Deep Dive Analysis of the client's org (running or done).
create or replace function public.code_dive_start_org(
  p_ticket_id text, p_analysis_id text,
  p_ba_email text default null, p_architect_email text default null, p_developer_email text default null)
returns text language plpgsql security definer set search_path = public as $$
declare v_ticket record; v_acc record; v_run record; v_id text; v_me text := current_user_email();
begin
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_ticket from tickets where id = p_ticket_id;
  if not found then raise exception 'ticket not found'; end if;
  select * into v_run from ticket_org_analyses where id = p_analysis_id and ticket_id = p_ticket_id;
  if not found then raise exception 'that org analysis is not on this ticket'; end if;
  if v_run.status = 'error' then raise exception 'that org analysis failed: run it again first'; end if;
  if exists (select 1 from ticket_code_dives where ticket_id = p_ticket_id
             and stage not in ('developer', 'rejected', 'error')) then
    raise exception 'incident progress is already open on this ticket';
  end if;
  select * into v_acc from concierge_accounts
   where lower(trim(name)) = lower(trim(coalesce(v_ticket.account, ''))) limit 1;
  insert into ticket_code_dives (ticket_id, source, stage, org_analysis_id, action_payload,
      code_summary, ba_email, architect_email, developer_email, progress, created_by)
  values (p_ticket_id, 'org', 'code_check', v_run.id,
      jsonb_build_object('org_return', 'ba_gate', 'by', v_me),
      format('The client''s Salesforce org is used: %s%s, read by the Deep Dive Analysis.',
             coalesce(v_run.org_name, v_run.org_id, 'org'), case when v_run.is_sandbox then ' (sandbox)' else '' end),
      lower(coalesce(nullif(trim(p_ba_email), ''), v_acc.dd_ba_email)),
      lower(coalesce(nullif(trim(p_architect_email), ''), v_acc.dd_architect_email)),
      lower(coalesce(nullif(trim(p_developer_email), ''), v_acc.dd_developer_email)),
      'Deep Dive Analysis: reading the client''s org', v_me)
  returning id into v_id;
  if (select ba_email from ticket_code_dives where id = v_id) is null
     or (select architect_email from ticket_code_dives where id = v_id) is null then
    raise exception 'name the BA and the architect / tech lead (or set them on the account)';
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, body_md, data)
  values (v_id, 1, 'code_check', 'human', v_me,
          format('Incident progress started from the Deep Dive Analysis of the client''s org (%s, analysis %s)',
                 coalesce(v_run.org_name, v_run.org_id, 'org'), left(v_run.id, 8)),
          jsonb_build_object('org_analysis_id', v_run.id, 'source', 'org'));
  perform code_dive_org_sync(v_id);
  return v_id;
end $$;

-- Link a new org analysis to an org deep dive: the BA or the architect / tech lead adding (or
-- changing) context, the architect giving a scope, or anyone retrying after a failed analysis.
create or replace function public.code_dive_org_rerun(
  p_dive_id text, p_analysis_id text, p_text text default null, p_replace boolean default false,
  p_objects text[] default null, p_components text[] default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_dive record; v_run record; v_role text := code_dive_open_role(p_dive_id); v_me text := current_user_email();
  v_back text; v_scope boolean;
begin
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.source <> 'org' then raise exception 'this is not a deep dive from the org'; end if;
  select * into v_run from ticket_org_analyses
   where id = p_analysis_id and ticket_id = v_dive.ticket_id and status in ('running', 'done');
  if not found then raise exception 'that org analysis is not on this ticket'; end if;
  v_scope := coalesce(array_length(p_objects, 1), 0) + coalesce(array_length(p_components, 1), 0) > 0;

  if v_dive.stage = 'code_check' and v_dive.error is not null then
    v_back := coalesce(v_dive.action_payload ->> 'org_return', 'ba_gate');   -- a retry: anyone
    v_role := null;
  elsif v_role = 'ba' then
    if coalesce(trim(p_text), '') = '' then raise exception 'write the context first'; end if;
    v_back := 'ba_gate';
  elsif v_role = 'architect' then
    if coalesce(trim(p_text), '') = '' and not v_scope then raise exception 'write the context or name the scope first'; end if;
    v_back := 'architect_gate';
  else
    raise exception 'this step is not yours, or it is not waiting';
  end if;

  if v_scope then
    update ticket_code_dives set scope_objects = coalesce(p_objects, '{}'), scope_components = coalesce(p_components, '{}')
    where id = p_dive_id;
    insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
    values (p_dive_id, v_dive.version + 1, 'scope', 'human', v_me, 'architect',
            'Scope: ' || array_to_string(coalesce(p_objects, '{}') || coalesce(p_components, '{}'), ', '),
            jsonb_build_object('objects', p_objects, 'components', p_components));
  end if;
  if coalesce(trim(p_text), '') <> '' then
    insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
    values (p_dive_id, v_dive.version + 1, 'context', 'human', v_me, v_role, p_text,
            jsonb_build_object('replace', p_replace));
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'code_check', 'human', v_me, v_role,
          format('Org analysis run again (%s, analysis %s)', coalesce(v_run.org_name, v_run.org_id, 'org'), left(v_run.id, 8)),
          jsonb_build_object('org_analysis_id', v_run.id, 'source', 'org'));
  update ticket_code_dives set
    stage = 'code_check', org_analysis_id = v_run.id, error = null, pending_action = null,
    action_payload = jsonb_build_object('org_return', v_back, 'by', v_me),
    progress = 'Deep Dive Analysis: reading the client''s org',
    imported_analysis_id = null, imported_run_id = null, imported_saved_at = null, imported_by = null,
    version = version + 1, updated_at = now()
  where id = p_dive_id;
  perform code_dive_org_sync(p_dive_id);
end $$;

-- Decide the open gate. Applied here, in the cockpit only, on a deep dive from the org and on an
-- imported analysis; otherwise the worker applies it to the ADLC engine.
create or replace function public.code_dive_decide(p_dive_id text, p_approve boolean, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_role text := code_dive_open_role(p_dive_id); v_dive record; v_imported boolean; v_org boolean; v_body text;
begin
  if v_role is null then raise exception 'this gate is not yours to decide, or it is not waiting'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if v_role = 'architect' and v_dive.stage <> 'architect_gate' then
    raise exception 'the analysis has not run yet: give the scope first';
  end if;
  if not p_approve and coalesce(trim(p_note), '') = '' then
    raise exception 'say why you reject it';
  end if;
  v_org := v_dive.source = 'org';
  v_imported := not v_org and v_role = 'architect' and v_dive.imported_analysis_id is not null;
  v_body := case when p_approve then 'Approved' else 'Rejected' end
         || case when v_org then ' on the Deep Dive Analysis of the client''s org, recorded in the cockpit only'
                 when v_imported then format(' on an imported analysis (%s), recorded in the cockpit only',
                    coalesce('run ' || left(v_dive.imported_run_id, 8), 'analysis ' || left(v_dive.imported_analysis_id, 8)))
                 else '' end
         || case when p_approve then '' else ': ' || p_note end;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version, 'gate', 'human', current_user_email(), v_role, v_body,
          jsonb_build_object('approve', p_approve, 'note', p_note, 'imported', v_imported or (v_org and v_role = 'architect'),
                             'source', v_dive.source, 'analysis_id', coalesce(v_dive.imported_analysis_id, v_dive.org_analysis_id),
                             'run_id', v_dive.imported_run_id, 'engine_told', not (v_imported or v_org)));
  if v_org then
    update ticket_code_dives set
      stage = case when not p_approve then 'rejected' when v_role = 'ba' then 'scope' else 'developer' end,
      pending_action = null, action_payload = '{}'::jsonb, updated_at = now()
    where id = p_dive_id;
  elsif v_imported then
    update ticket_code_dives set stage = case when p_approve then 'developer' else 'rejected' end,
      pending_action = null, action_payload = '{}'::jsonb, updated_at = now()
    where id = p_dive_id;
  else
    update ticket_code_dives set
      pending_action = case when v_role = 'ba' then 'apply_ba' else 'apply_architect' end,
      action_payload = jsonb_build_object('approve', p_approve, 'note', p_note, 'by', current_user_email()),
      updated_at = now()
    where id = p_dive_id;
  end if;
end $$;

-- Take a saved analysis on this ticket as the design. On a deep dive from code: a saved code
-- analysis. On a deep dive from the org: any finished analysis on the ticket (org or code).
create or replace function public.code_dive_use_existing(
  p_dive_id text, p_analysis_id text, p_objects text[] default null, p_components text[] default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_dive record; v_an record; v_me text := current_user_email(); v_run text; v_label text;
begin
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'scope' or v_dive.pending_action is not null or v_dive.error is not null
     or lower(coalesce(v_dive.architect_email, '')) <> v_me then
    raise exception 'only the architect / tech lead can use an existing analysis, at the scope step, after the BA has approved';
  end if;
  select * into v_an from ticket_org_analyses
   where id = p_analysis_id and ticket_id = v_dive.ticket_id
     and (connection = 'code' or v_dive.source = 'org')
     and status = 'done' and coalesce(trim(analysis_md), '') <> '';
  if not found then raise exception 'that saved analysis is not on this ticket'; end if;

  v_run := nullif(v_an.usage ->> 'run_id', '');
  v_label := format('Existing analysis (%s, saved %s) used by %s, not rerun',
                    coalesce('run ' || left(v_run, 8), 'analysis ' || left(v_an.id, 8)),
                    to_char(v_an.created_at at time zone 'America/New_York', 'FMDD Mon YYYY'), v_me);

  update ticket_code_dives set
    scope_objects = coalesce(p_objects, scope_objects),
    scope_components = coalesce(p_components, scope_components),
    result_md = v_an.analysis_md,
    imported_analysis_id = v_an.id, imported_run_id = v_run, imported_saved_at = v_an.created_at,
    imported_by = v_me,
    stage = 'architect_gate', pending_action = null, action_payload = '{}'::jsonb,
    version = version + 1, updated_at = now()
  where id = p_dive_id;

  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'imported_analysis', 'human', v_me, 'architect', v_label,
          jsonb_build_object('analysis_id', v_an.id, 'run_id', v_run, 'saved_at', v_an.created_at,
                             'engine_told', false, 'model_cost', 0));
end $$;

-- The engine steps do not apply to a deep dive from the org.
create or replace function public.code_dive_org_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.source = 'org' and new.pending_action is not null then
    raise exception 'a deep dive from the org has no ADLC engine step: rerun the org analysis instead';
  end if;
  return new;
end $$;
drop trigger if exists ticket_code_dives_org_guard on public.ticket_code_dives;
create trigger ticket_code_dives_org_guard before insert or update of pending_action on public.ticket_code_dives
  for each row execute function public.code_dive_org_guard();

-- The worker takes only deep dives from code.
create or replace function public.code_dive_claim()
returns setof public.ticket_code_dives language plpgsql security definer set search_path = public as $$
begin
  return query
  update ticket_code_dives d set claimed_at = now(), updated_at = now()
  where d.id = (select id from ticket_code_dives
                where pending_action is not null and source = 'code'
                  and (claimed_at is null or claimed_at < now() - interval '20 minutes')
                order by updated_at for update skip locked limit 1)
  returning d.*;
end $$;

revoke all on function public.code_dive_claim() from public, anon, authenticated;
revoke all on function public.code_dive_start_org(text, text, text, text, text) from public, anon;
revoke all on function public.code_dive_org_rerun(text, text, text, boolean, text[], text[]) from public, anon;
grant execute on function public.code_dive_start_org(text, text, text, text, text) to authenticated;
grant execute on function public.code_dive_org_rerun(text, text, text, boolean, text[], text[]) to authenticated;
grant execute on function public.code_dive_decide(text, boolean, text) to authenticated;
grant execute on function public.code_dive_use_existing(text, text, text[], text[]) to authenticated;
