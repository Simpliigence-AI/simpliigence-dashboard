-- 074_support_ticket_flow.sql  (needs 073)
-- Support tickets on the ADLC engine (PR 2, first part). A deep dive started from the account's
-- production / sandbox repos is a support ticket: one reviewer, no BA or scope step.
--   * Readiness on the ticket text. READY: the AI accepts the engine's requirement gate and says
--     so on the ticket. NOT READY: the gate waits on the reviewer, who adds context (rerun) or
--     accepts it anyway.
--   * Impact and investigation run with no scope. When the investigation leaves questions, the
--     dive waits at 'info_request': the reviewer answers in a note (the analysis runs again with
--     it) or skips them (the design is drafted).
--   * Design review is the engine's architecture gate, decided by the reviewer.

alter table public.ticket_code_dives
  add column if not exists flow text not null default 'story';
alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_flow_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_flow_check
  check (flow in ('story', 'support'));

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_stage_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_stage_check
  check (stage in ('code_check', 'readiness', 'ba_gate', 'scope', 'analysis', 'info_request',
                   'architect_gate', 'developer', 'rejected', 'error'));

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_pending_action_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_pending_action_check
  check (pending_action in ('start', 'rerun_readiness', 'apply_ba', 'analyse', 'rerun_design',
                            'apply_architect', 'answer_info', 'skip_info'));

alter table public.ticket_code_dive_events drop constraint if exists ticket_code_dive_events_kind_check;
alter table public.ticket_code_dive_events add constraint ticket_code_dive_events_kind_check
  check (kind in ('code_check', 'readiness', 'context', 'gate', 'scope', 'impact', 'investigation',
                  'design', 'report', 'error', 'imported_analysis', 'info_request'));

-- A dive that reads the account's repos is a support ticket.
create or replace function public.code_dive_set_flow()
returns trigger language plpgsql as $$
begin
  if new.prod_repo_url is not null or new.sandbox_repo_url is not null then
    new.flow := 'support';
  end if;
  return new;
end $$;
drop trigger if exists code_dive_set_flow on public.ticket_code_dives;
create trigger code_dive_set_flow before insert on public.ticket_code_dives
  for each row execute function public.code_dive_set_flow();

-- Whose step is open. On a support ticket the reviewer is the architect / tech lead (the BA is the
-- same person, for the engine's requirement gate), and also answers information requests.
create or replace function public.code_dive_open_role(p_dive_id text)
returns text language sql stable security definer set search_path = public as $$
  select public.partner_guard(public.partner_dive_ok(p_dive_id));
  select case
    when stage = 'ba_gate' and lower(ba_email) = current_user_email() then 'ba'
    when stage in ('scope', 'architect_gate', 'info_request') and lower(architect_email) = current_user_email() then 'architect'
    else null end
  from ticket_code_dives where id = p_dive_id and pending_action is null;
$$;

-- The reviewer answers the AI's questions (the analysis runs again with the answer) or skips them
-- (the design is drafted with the questions left open).
create or replace function public.code_dive_answer_info(p_dive_id text, p_text text, p_skip boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'info_request' or v_dive.pending_action is not null then
    raise exception 'the AI is not waiting for information on this ticket';
  end if;
  if lower(coalesce(v_dive.architect_email, '')) <> current_user_email() then
    raise exception 'only the reviewer can answer the AI''s questions';
  end if;
  if not p_skip and coalesce(trim(p_text), '') = '' then
    raise exception 'write the answer, or skip the questions';
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'context', 'human', current_user_email(), 'architect',
          case when p_skip then 'Questions skipped' || coalesce(': ' || nullif(trim(p_text), ''), '')
               else p_text end,
          jsonb_build_object('info_answer', true, 'skip', p_skip));
  update ticket_code_dives set
    pending_action = case when p_skip then 'skip_info' else 'answer_info' end,
    action_payload = jsonb_build_object('text', p_text, 'skip', p_skip, 'by', current_user_email()),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;

revoke all on function public.code_dive_answer_info(text, text, boolean) from public, anon;
grant execute on function public.code_dive_answer_info(text, text, boolean) to authenticated;
