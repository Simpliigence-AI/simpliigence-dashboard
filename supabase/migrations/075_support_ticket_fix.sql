-- 075_support_ticket_fix.sql  (needs 074)
-- Support tickets, PR 2 part 2: the fix on a sandbox branch, and the fix review.
--   * After the design review, the worker builds the fix with the engine's developer agent and
--     pushes it to a new branch of the sandbox repo, with a pull request. It never touches the
--     production repo. If sandbox has drifted from production (or there is no sandbox repo), the
--     dive waits at 'drift_blocked' until sandbox is realigned (PR 4).
--   * The engine's independent review reads the change. The reviewer then decides the fix review:
--     approve (with a reason when the review found blocking issues: it is recorded as an
--     override), or send it back with a note and the fix is built again on the same branch.

alter table public.ticket_code_dives
  add column if not exists fix_branch text,
  add column if not exists fix_commit text,
  add column if not exists fix_pr_url text,
  add column if not exists fix_attempt integer not null default 0,
  add column if not exists review_number integer,
  add column if not exists review_verdict text;

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_stage_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_stage_check
  check (stage in ('code_check', 'readiness', 'ba_gate', 'scope', 'analysis', 'info_request',
                   'architect_gate', 'drift_blocked', 'build', 'fix_review', 'developer',
                   'rejected', 'error'));

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_pending_action_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_pending_action_check
  check (pending_action in ('start', 'rerun_readiness', 'apply_ba', 'analyse', 'rerun_design',
                            'apply_architect', 'answer_info', 'skip_info', 'build_fix',
                            'apply_fix_review'));

alter table public.ticket_code_dive_events drop constraint if exists ticket_code_dive_events_kind_check;
alter table public.ticket_code_dive_events add constraint ticket_code_dive_events_kind_check
  check (kind in ('code_check', 'readiness', 'context', 'gate', 'scope', 'impact', 'investigation',
                  'design', 'report', 'error', 'imported_analysis', 'info_request', 'build',
                  'review', 'pull_request'));

create or replace function public.code_dive_open_role(p_dive_id text)
returns text language sql stable security definer set search_path = public as $$
  select public.partner_guard(public.partner_dive_ok(p_dive_id));
  select case
    when stage = 'ba_gate' and lower(ba_email) = current_user_email() then 'ba'
    when stage in ('scope', 'architect_gate', 'info_request', 'fix_review', 'drift_blocked')
         and lower(architect_email) = current_user_email() then 'architect'
    else null end
  from ticket_code_dives where id = p_dive_id and pending_action is null;
$$;

-- The reviewer's fix review. Approve, or send back with a note (the fix is built again). When the
-- engine's review found blocking issues, approving needs a reason and is recorded as an override.
create or replace function public.code_dive_fix_review(p_dive_id text, p_approve boolean, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'fix_review' or v_dive.pending_action is not null then
    raise exception 'the fix is not waiting for review';
  end if;
  if lower(coalesce(v_dive.architect_email, '')) <> current_user_email() then
    raise exception 'only the reviewer can decide the fix review';
  end if;
  if coalesce(trim(p_note), '') = '' and (not p_approve or v_dive.review_verdict is distinct from 'passed') then
    raise exception '%', case when p_approve
      then 'the review found blocking issues: say why the fix is acceptable anyway'
      else 'say what must change' end;
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'gate', 'human', current_user_email(), 'architect',
          case when p_approve then 'Fix review: approved' else 'Fix review: sent back' end
            || coalesce(': ' || nullif(trim(p_note), ''), ''),
          jsonb_build_object('fix_review', true, 'approve', p_approve, 'note', p_note,
                             'override', p_approve and v_dive.review_verdict is distinct from 'passed'));
  update ticket_code_dives set
    pending_action = case when p_approve then 'apply_fix_review' else 'build_fix' end,
    action_payload = jsonb_build_object('approve', p_approve, 'note', p_note, 'by', current_user_email()),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;

revoke all on function public.code_dive_fix_review(text, boolean, text) from public, anon;
grant execute on function public.code_dive_fix_review(text, boolean, text) to authenticated;

-- Sandbox realigned (by people, PR 4 automates it): the reviewer asks for the fix to be built.
create or replace function public.code_dive_build_after_realign(p_dive_id text, p_note text)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'drift_blocked' or v_dive.pending_action is not null then
    raise exception 'the fix is not waiting on sandbox';
  end if;
  if lower(coalesce(v_dive.architect_email, '')) <> current_user_email() then
    raise exception 'only the reviewer can say sandbox is realigned';
  end if;
  if coalesce(trim(p_note), '') = '' then
    raise exception 'say how sandbox was realigned (the commit or deployment)';
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version, 'context', 'human', current_user_email(), 'architect',
          'Sandbox realigned with production: ' || p_note, jsonb_build_object('realigned', true));
  update ticket_code_dives set pending_action = 'build_fix',
    action_payload = jsonb_build_object('realigned', true, 'by', current_user_email()), updated_at = now()
  where id = p_dive_id;
end $$;

revoke all on function public.code_dive_build_after_realign(text, text) from public, anon;
grant execute on function public.code_dive_build_after_realign(text, text) to authenticated;
