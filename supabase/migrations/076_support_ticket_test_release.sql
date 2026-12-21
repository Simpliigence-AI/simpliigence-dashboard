-- 076_support_ticket_test_release.sql  (needs 075)
-- Support tickets, PR 2 part 3: the test plan, QA results, and the release package.
--   * After the fix review, the engine's tester writes the test plan for the reviewed change (a
--     scenario for each acceptance criterion). Someone runs it on the sandbox and records each
--     scenario: pass, fail, blocked or waived (with a reason). A failure sends the fix back to be
--     built again; when all pass or are waived, testing is complete.
--   * The engine then prepares the release package for production: the components to deploy from
--     sandbox, the risks and how to recover. Production needs evidence from the team's own
--     pipeline (check-only deploy, Apex tests, coverage) for exactly that revision. The reviewer
--     approves exactly that package; the developer deploys the listed components.

alter table public.ticket_code_dives
  add column if not exists test_plan_number integer,
  add column if not exists release_digest text,
  add column if not exists release_blocked boolean;

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_stage_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_stage_check
  check (stage in ('code_check', 'readiness', 'ba_gate', 'scope', 'analysis', 'info_request',
                   'architect_gate', 'drift_blocked', 'build', 'fix_review', 'testing',
                   'release_review', 'developer', 'rejected', 'error'));

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_pending_action_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_pending_action_check
  check (pending_action in ('start', 'rerun_readiness', 'apply_ba', 'analyse', 'rerun_design',
                            'apply_architect', 'answer_info', 'skip_info', 'build_fix',
                            'apply_fix_review', 'record_tests', 'record_evidence', 'apply_release'));

alter table public.ticket_code_dive_events drop constraint if exists ticket_code_dive_events_kind_check;
alter table public.ticket_code_dive_events add constraint ticket_code_dive_events_kind_check
  check (kind in ('code_check', 'readiness', 'context', 'gate', 'scope', 'impact', 'investigation',
                  'design', 'report', 'error', 'imported_analysis', 'info_request', 'build',
                  'review', 'pull_request', 'test_plan', 'test_result', 'release'));

create or replace function public.code_dive_open_role(p_dive_id text)
returns text language sql stable security definer set search_path = public as $$
  select public.partner_guard(public.partner_dive_ok(p_dive_id));
  select case
    when stage = 'ba_gate' and lower(ba_email) = current_user_email() then 'ba'
    when stage in ('scope', 'architect_gate', 'info_request', 'fix_review', 'drift_blocked',
                   'release_review')
         and lower(architect_email) = current_user_email() then 'architect'
    else null end
  from ticket_code_dives where id = p_dive_id and pending_action is null;
$$;

-- QA results for the current plan: [{"scenario": "S1", "result": "pass|fail|blocked|waived",
-- "note": "..."}]. Whoever ran the tests records them (not necessarily the reviewer); a note is
-- needed for anything but a pass.
create or replace function public.code_dive_record_tests(p_dive_id text, p_results jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record; r jsonb;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'testing' or v_dive.pending_action is not null then
    raise exception 'the fix is not waiting for test results';
  end if;
  if jsonb_typeof(p_results) <> 'array' or jsonb_array_length(p_results) = 0 then
    raise exception 'record at least one scenario';
  end if;
  for r in select * from jsonb_array_elements(p_results) loop
    if coalesce(r->>'result', '') not in ('pass', 'fail', 'blocked', 'waived') then
      raise exception 'a result is pass, fail, blocked or waived';
    end if;
    if r->>'result' <> 'pass' and coalesce(trim(r->>'note'), '') = '' then
      raise exception 'say what you saw for %', r->>'scenario';
    end if;
  end loop;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version, 'test_result', 'human', current_user_email(), 'developer',
          (select string_agg(format('%s: %s%s', x->>'scenario', x->>'result',
                                    coalesce(' (' || nullif(trim(x->>'note'), '') || ')', '')), E'\n')
             from jsonb_array_elements(p_results) x),
          jsonb_build_object('plan', v_dive.test_plan_number, 'results', p_results));
  update ticket_code_dives set pending_action = 'record_tests',
    action_payload = jsonb_build_object('results', p_results, 'by', current_user_email()), updated_at = now()
  where id = p_dive_id;
end $$;

-- Evidence from the team's own pipeline for the release package: [{"requirement":
-- "check_only_deploy", "result": "pass|fail", "reference": "deploy id or link", "detail": ""}].
create or replace function public.code_dive_release_evidence(p_dive_id text, p_items jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record; r jsonb;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'release_review' or v_dive.pending_action is not null then
    raise exception 'the release package is not waiting for evidence';
  end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'record at least one check';
  end if;
  for r in select * from jsonb_array_elements(p_items) loop
    if coalesce(r->>'result', '') not in ('pass', 'fail') then raise exception 'a check passed or failed'; end if;
    if coalesce(trim(r->>'reference'), '') = '' then
      raise exception 'say where the result of % is (a deployment id or a link)', r->>'requirement';
    end if;
  end loop;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version, 'release', 'human', current_user_email(), 'developer',
          (select string_agg(format('%s: %s (%s)', x->>'requirement', x->>'result', x->>'reference'), E'\n')
             from jsonb_array_elements(p_items) x),
          jsonb_build_object('evidence', p_items));
  update ticket_code_dives set pending_action = 'record_evidence',
    action_payload = jsonb_build_object('items', p_items, 'by', current_user_email()), updated_at = now()
  where id = p_dive_id;
end $$;

-- The reviewer approves exactly the current release package, or sends the fix back with a note.
create or replace function public.code_dive_release_decide(p_dive_id text, p_approve boolean, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'release_review' or v_dive.pending_action is not null then
    raise exception 'the release package is not waiting for approval';
  end if;
  if lower(coalesce(v_dive.architect_email, '')) <> current_user_email() then
    raise exception 'only the reviewer can approve the release';
  end if;
  if p_approve and coalesce(v_dive.release_blocked, true) then
    raise exception 'the package is blocked: record the missing evidence first';
  end if;
  if not p_approve and coalesce(trim(p_note), '') = '' then raise exception 'say what must change'; end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'gate', 'human', current_user_email(), 'architect',
          case when p_approve then 'Release approved: package ' || left(v_dive.release_digest, 16)
               else 'Release sent back: ' || p_note end,
          jsonb_build_object('release', true, 'approve', p_approve, 'note', p_note, 'digest', v_dive.release_digest));
  update ticket_code_dives set
    pending_action = case when p_approve then 'apply_release' else 'build_fix' end,
    action_payload = jsonb_build_object('approve', p_approve, 'note', p_note, 'by', current_user_email(),
                                        'from', 'release'),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;

revoke all on function public.code_dive_record_tests(text, jsonb) from public, anon;
grant execute on function public.code_dive_record_tests(text, jsonb) to authenticated;
revoke all on function public.code_dive_release_evidence(text, jsonb) from public, anon;
grant execute on function public.code_dive_release_evidence(text, jsonb) to authenticated;
revoke all on function public.code_dive_release_decide(text, boolean, text) from public, anon;
grant execute on function public.code_dive_release_decide(text, boolean, text) to authenticated;
