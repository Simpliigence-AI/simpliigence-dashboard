-- 083_support_production_deploy.sql  (needs 082)
-- Support tickets: the release goes to the client's production org (plan agreed with Vivin, 22 Dec:
-- https://claude.ai/artifact/EjAKSpe4VzER5pgB42nYsd).
--   * After the release approval, the worker puts the release on a branch of the account's production
--     repo and runs that repo's own GitHub Action (the nightly backup's JWT login): it reads the
--     listed components from production (the rollback copy), reports drift, and validates the
--     release in production with tests. Nothing changes in production.
--   * Drift is a hard stop: with any difference from what the fix was built on, the deploy needs a
--     written approval of the change for production.
--   * Anyone with access to the ticket approves the deploy (usually the reviewer). The worker then
--     quick-deploys exactly the validated package and merges the release pull request.
--   * Roll back redeploys the copy read before the deploy. New components are listed for removal.
-- An account with no production repo keeps the hand deploy, as before.

alter table public.ticket_code_dives
  add column if not exists prod_release_branch text,
  add column if not exists prod_release_pr_url text,
  add column if not exists prod_validation_id text,
  add column if not exists prod_validation_ok boolean,
  add column if not exists prod_drift jsonb,
  add column if not exists prod_rollback_branch text,
  add column if not exists prod_checked_at timestamptz,
  add column if not exists prod_deployed_at timestamptz,
  add column if not exists prod_deployed_by text,
  add column if not exists prod_rolled_back_at timestamptz;

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_stage_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_stage_check
  check (stage in ('code_check', 'readiness', 'ba_gate', 'scope', 'analysis', 'info_request',
                   'architect_gate', 'drift_blocked', 'build', 'fix_review', 'sandbox_deploy', 'testing',
                   'release_review', 'prod_check', 'prod_approval', 'prod_deploy',
                   'developer', 'rejected', 'error'));

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_pending_action_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_pending_action_check
  check (pending_action in ('start', 'rerun_readiness', 'apply_ba', 'analyse', 'rerun_design',
                            'apply_architect', 'answer_info', 'skip_info', 'build_fix',
                            'apply_fix_review', 'record_tests', 'record_evidence', 'apply_release',
                            'accept_evidence', 'recheck_prod', 'deploy_prod', 'rollback_prod'));

alter table public.ticket_code_dive_events drop constraint if exists ticket_code_dive_events_kind_check;
alter table public.ticket_code_dive_events add constraint ticket_code_dive_events_kind_check
  check (kind in ('code_check', 'readiness', 'context', 'gate', 'scope', 'impact', 'investigation',
                  'design', 'report', 'error', 'imported_analysis', 'info_request', 'build',
                  'review', 'pull_request', 'test_plan', 'test_result', 'release', 'sandbox_deploy',
                  'evidence_check', 'production'));

alter table public.ticket_code_dive_events drop constraint if exists ticket_code_dive_events_role_check;
alter table public.ticket_code_dive_events add constraint ticket_code_dive_events_role_check
  check (role in ('ba', 'architect', 'developer', 'worker', 'approver'));

-- Approve the production deploy: anyone with access to the ticket. With drift, a written approval.
create or replace function public.code_dive_prod_deploy(p_dive_id text, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'prod_approval' or v_dive.pending_action is not null then
    raise exception 'the release is not waiting for the production approval';
  end if;
  if v_dive.prod_validation_ok is not true or coalesce(v_dive.prod_validation_id, '') = '' then
    raise exception 'the validation in production did not pass: run the check again, or send the fix back';
  end if;
  if jsonb_typeof(v_dive.prod_drift) = 'array' and jsonb_array_length(v_dive.prod_drift) > 0
     and coalesce(trim(p_note), '') = '' then
    raise exception 'production differs from what the fix was built on: say why this change is approved for production';
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'gate', 'human', current_user_email(), 'approver',
          'Production deploy approved' || coalesce(': ' || nullif(trim(p_note), ''), ''),
          jsonb_build_object('production', true, 'approve', true, 'note', p_note,
                             'drift', coalesce(v_dive.prod_drift, '[]'::jsonb), 'validation_id', v_dive.prod_validation_id));
  update ticket_code_dives set pending_action = 'deploy_prod',
    action_payload = jsonb_build_object('note', p_note, 'by', current_user_email()),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_prod_deploy(text, text) from public, anon;
grant execute on function public.code_dive_prod_deploy(text, text) to authenticated;

-- Run the production check again (after drift was dealt with, or a failed validation).
create or replace function public.code_dive_prod_recheck(p_dive_id text)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'prod_approval' or v_dive.pending_action is not null then
    raise exception 'the release is not waiting for the production approval';
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, body_md)
  values (p_dive_id, v_dive.version + 1, 'context', 'human', current_user_email(), 'Production check run again');
  update ticket_code_dives set pending_action = 'recheck_prod',
    action_payload = jsonb_build_object('by', current_user_email()), version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_prod_recheck(text) from public, anon;
grant execute on function public.code_dive_prod_recheck(text) to authenticated;

-- Send the fix back from the production approval (a failed validation, or drift to fold in first).
create or replace function public.code_dive_prod_send_back(p_dive_id text, p_note text)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'prod_approval' or v_dive.pending_action is not null then
    raise exception 'the release is not waiting for the production approval';
  end if;
  if coalesce(trim(p_note), '') = '' then raise exception 'say what must change'; end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'gate', 'human', current_user_email(), 'approver',
          'Production deploy refused, fix sent back: ' || trim(p_note),
          jsonb_build_object('production', true, 'approve', false, 'note', p_note));
  update ticket_code_dives set pending_action = 'build_fix',
    action_payload = jsonb_build_object('approve', false, 'note', p_note, 'by', current_user_email(), 'from', 'production'),
    prod_validation_id = null, prod_validation_ok = null,
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_prod_send_back(text, text) from public, anon;
grant execute on function public.code_dive_prod_send_back(text, text) to authenticated;

-- Roll back a production deploy: the copy read from production before it is deployed again.
create or replace function public.code_dive_prod_rollback(p_dive_id text, p_note text)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'developer' or v_dive.pending_action is not null
     or v_dive.prod_deployed_at is null or v_dive.prod_rolled_back_at is not null then
    raise exception 'there is no production deploy to roll back';
  end if;
  if coalesce(trim(p_note), '') = '' then raise exception 'say why it is rolled back'; end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'gate', 'human', current_user_email(), 'approver',
          'Production rollback asked: ' || trim(p_note), jsonb_build_object('production', true, 'rollback', true, 'note', p_note));
  update ticket_code_dives set pending_action = 'rollback_prod',
    action_payload = jsonb_build_object('note', p_note, 'by', current_user_email()),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_prod_rollback(text, text) from public, anon;
grant execute on function public.code_dive_prod_rollback(text, text) to authenticated;
