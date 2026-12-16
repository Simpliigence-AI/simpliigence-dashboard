-- 057_code_dive_use_existing.sql
-- "Use existing analysis" at the Scope step of the Deep Dive from code.
--
-- When the ticket already has a saved code analysis (ticket_org_analyses, connection 'code'), the
-- architect / tech lead can take it as the design instead of running impact, investigation and
-- design again. The dive goes straight to the architect / tech lead gate with that analysis.
--
--   * Only the assigned architect / tech lead, only at the Scope step (so only after the BA approved).
--   * No engine run and no model call.
--   * An approval or rejection on an imported analysis is recorded in the cockpit only: the engine
--     never ran this design, so it is not told. The gate event says "on an imported analysis".
--   * Add context and rerun / Change context start a normal engine run (impact, investigation and
--     design) from the scope; once the engine has designed it, the dive is no longer imported.

alter table public.ticket_code_dives
  add column if not exists imported_analysis_id text references public.ticket_org_analyses(id) on delete set null,
  add column if not exists imported_run_id text,
  add column if not exists imported_saved_at timestamptz,
  add column if not exists imported_by text;

alter table public.ticket_code_dive_events drop constraint if exists ticket_code_dive_events_kind_check;
alter table public.ticket_code_dive_events add constraint ticket_code_dive_events_kind_check
  check (kind in ('code_check', 'readiness', 'context', 'gate', 'scope', 'impact', 'investigation',
                  'design', 'report', 'error', 'imported_analysis'));

-- Take a saved code analysis on this ticket as the design. The architect / tech lead only.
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
   where id = p_analysis_id and ticket_id = v_dive.ticket_id and connection = 'code'
     and status = 'done' and coalesce(trim(analysis_md), '') <> '';
  if not found then raise exception 'that saved code analysis is not on this ticket'; end if;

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

-- Decide the open gate. On an imported analysis the architect's decision is applied here, in the
-- cockpit only (the engine never ran this design); otherwise the worker applies it to the engine.
create or replace function public.code_dive_decide(p_dive_id text, p_approve boolean, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_role text := code_dive_open_role(p_dive_id); v_dive record; v_imported boolean; v_body text;
begin
  if v_role is null then raise exception 'this gate is not yours to decide, or it is not waiting'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if v_role = 'architect' and v_dive.stage <> 'architect_gate' then
    raise exception 'the analysis has not run yet: give the scope first';
  end if;
  if not p_approve and coalesce(trim(p_note), '') = '' then
    raise exception 'say why you reject it';
  end if;
  v_imported := v_role = 'architect' and v_dive.imported_analysis_id is not null;
  v_body := case when p_approve then 'Approved' else 'Rejected' end
         || case when v_imported then format(' on an imported analysis (%s), recorded in the cockpit only',
                    coalesce('run ' || left(v_dive.imported_run_id, 8), 'analysis ' || left(v_dive.imported_analysis_id, 8)))
                 else '' end
         || case when p_approve then '' else ': ' || p_note end;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version, 'gate', 'human', current_user_email(), v_role, v_body,
          jsonb_build_object('approve', p_approve, 'note', p_note, 'imported', v_imported,
                             'analysis_id', v_dive.imported_analysis_id, 'run_id', v_dive.imported_run_id,
                             'engine_told', not v_imported));
  if v_imported then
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

-- Add (or replace) context and rerun. On an imported analysis the engine has not analysed the
-- ticket yet, so the rerun is a full analysis from the scope: the scope can be given here.
drop function if exists public.code_dive_add_context(text, text, boolean);
create or replace function public.code_dive_add_context(
  p_dive_id text, p_text text, p_replace boolean default false,
  p_objects text[] default null, p_components text[] default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_role text := code_dive_open_role(p_dive_id); v_dive record;
begin
  if v_role is null then raise exception 'this step is not yours, or it is not waiting'; end if;
  if coalesce(trim(p_text), '') = '' then raise exception 'write the context first'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if v_role = 'architect' and v_dive.stage <> 'architect_gate' then
    raise exception 'run the analysis first: give the scope';
  end if;
  if v_role = 'architect' and v_dive.imported_analysis_id is not null then
    if coalesce(array_length(p_objects, 1), 0) + coalesce(array_length(p_components, 1), 0) > 0 then
      update ticket_code_dives set scope_objects = coalesce(p_objects, '{}'), scope_components = coalesce(p_components, '{}')
      where id = p_dive_id;
      insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
      values (p_dive_id, v_dive.version + 1, 'scope', 'human', current_user_email(), 'architect',
              'Scope: ' || array_to_string(coalesce(p_objects, '{}') || coalesce(p_components, '{}'), ', '),
              jsonb_build_object('objects', p_objects, 'components', p_components));
    elsif coalesce(array_length(v_dive.scope_objects, 1), 0) + coalesce(array_length(v_dive.scope_components, 1), 0) = 0 then
      raise exception 'the engine has not analysed this ticket yet: name at least one object, field, class or screen for the analysis';
    end if;
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'context', 'human', current_user_email(), v_role, p_text,
          jsonb_build_object('replace', p_replace));
  update ticket_code_dives set
    pending_action = case when v_role = 'ba' then 'rerun_readiness' else 'rerun_design' end,
    action_payload = jsonb_build_object('text', p_text, 'replace', p_replace, 'by', current_user_email(),
                                        'from_imported', v_dive.imported_analysis_id is not null),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;

revoke all on function public.code_dive_use_existing(text, text, text[], text[]) from public, anon;
revoke all on function public.code_dive_add_context(text, text, boolean, text[], text[]) from public, anon;
grant execute on function public.code_dive_use_existing(text, text, text[], text[]) to authenticated;
grant execute on function public.code_dive_decide(text, boolean, text) to authenticated;
grant execute on function public.code_dive_add_context(text, text, boolean, text[], text[]) to authenticated;
