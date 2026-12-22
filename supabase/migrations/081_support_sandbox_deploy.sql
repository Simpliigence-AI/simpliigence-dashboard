-- 081_support_sandbox_deploy.sql  (needs 076)
-- Support tickets: the reviewed fix is deployed to the sandbox org before testing.
--   * Once the reviewer approves the fix, the worker deploys the fix branch to the sandbox org with
--     the sandbox repo's own GitHub Action (the same JWT login as the nightly backup; the worker and
--     the cockpit hold no Salesforce login). Only the files the fix changed are deployed.
--   * The developer then confirms it there by recording the test plan. When every scenario passed
--     or was waived, the pull request is merged and the release package is prepared.
--   * A failed deploy can be retried, or the fix sent back to be built again with a note.

alter table public.ticket_code_dives
  add column if not exists sandbox_deploy_commit text,
  add column if not exists sandbox_deploy_url text;

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_stage_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_stage_check
  check (stage in ('code_check', 'readiness', 'ba_gate', 'scope', 'analysis', 'info_request',
                   'architect_gate', 'drift_blocked', 'build', 'fix_review', 'sandbox_deploy', 'testing',
                   'release_review', 'developer', 'rejected', 'error'));

alter table public.ticket_code_dive_events drop constraint if exists ticket_code_dive_events_kind_check;
alter table public.ticket_code_dive_events add constraint ticket_code_dive_events_kind_check
  check (kind in ('code_check', 'readiness', 'context', 'gate', 'scope', 'impact', 'investigation',
                  'design', 'report', 'error', 'imported_analysis', 'info_request', 'build',
                  'review', 'pull_request', 'test_plan', 'test_result', 'release', 'sandbox_deploy'));

-- The sandbox deploy failed for a reason in the fix: the reviewer sends it back to be built again.
create or replace function public.code_dive_resend_fix(p_dive_id text, p_note text)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'sandbox_deploy' or v_dive.pending_action is not null or v_dive.error is null then
    raise exception 'the sandbox deploy has not failed';
  end if;
  if lower(coalesce(v_dive.architect_email, '')) <> current_user_email() then
    raise exception 'only the reviewer can send the fix back';
  end if;
  if coalesce(trim(p_note), '') = '' then raise exception 'say what must change'; end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'gate', 'human', current_user_email(), 'architect',
          'Sandbox deploy failed, fix sent back: ' || trim(p_note),
          jsonb_build_object('fix_review', true, 'approve', false, 'note', p_note, 'after_deploy', true));
  update ticket_code_dives set
    pending_action = 'build_fix', error = null,
    action_payload = jsonb_build_object('approve', false, 'note', p_note, 'by', current_user_email()),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_resend_fix(text, text) from public, anon;
grant execute on function public.code_dive_resend_fix(text, text) to authenticated;
