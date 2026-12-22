-- 082_test_evidence_check.sql  (needs 081)
-- Support tickets: the developer's sandbox testing is backed by evidence, and the AI checks it
-- before the release (Vivin, 22 Dec: "they will have to upload the test results ... validated by AI").
--   * Every scenario result needs evidence: a note on what was seen, and/or files (screenshots,
--     exports) attached to the ticket. A pass with nothing behind it is refused.
--   * When every scenario passed or was waived, the worker's AI check reads the evidence against the
--     test plan and the ticket, scenario by scenario: supported, weak or missing.
--   * Gaps keep testing open: the developer adds evidence for those scenarios, or the reviewer
--     accepts the gaps with a written reason. The check informs people; it never approves.
--   * Evidence files stay in the private ticket-attachments bucket. The AI check sends the notes,
--     screenshots (images) and the text of small text files to the model, nothing else.

alter table public.ticket_code_dives
  add column if not exists evidence_gaps boolean;

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_pending_action_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_pending_action_check
  check (pending_action in ('start', 'rerun_readiness', 'apply_ba', 'analyse', 'rerun_design',
                            'apply_architect', 'answer_info', 'skip_info', 'build_fix',
                            'apply_fix_review', 'record_tests', 'record_evidence', 'apply_release',
                            'accept_evidence'));

alter table public.ticket_code_dive_events drop constraint if exists ticket_code_dive_events_kind_check;
alter table public.ticket_code_dive_events add constraint ticket_code_dive_events_kind_check
  check (kind in ('code_check', 'readiness', 'context', 'gate', 'scope', 'impact', 'investigation',
                  'design', 'report', 'error', 'imported_analysis', 'info_request', 'build',
                  'review', 'pull_request', 'test_plan', 'test_result', 'release', 'sandbox_deploy',
                  'evidence_check'));

-- Results for the current plan: [{"scenario": "S1", "result": "pass|fail|blocked|waived",
-- "note": "...", "attachments": ["<ticket_attachments.id>", ...]}]. Each needs a note or a file.
create or replace function public.code_dive_record_tests(p_dive_id text, p_results jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record; r jsonb; v_files int;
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
    v_files := case when jsonb_typeof(r->'attachments') = 'array' then jsonb_array_length(r->'attachments') else 0 end;
    if v_files > 0 and exists (
      select 1 from jsonb_array_elements_text(r->'attachments') a
      where not exists (select 1 from ticket_attachments t where t.id = a and t.ticket_id = v_dive.ticket_id)) then
      raise exception 'a file for % is not attached to this ticket', r->>'scenario';
    end if;
    if r->>'result' <> 'pass' and coalesce(trim(r->>'note'), '') = '' then
      raise exception 'say what you saw for %', r->>'scenario';
    end if;
    if r->>'result' = 'pass' and coalesce(trim(r->>'note'), '') = '' and v_files = 0 then
      raise exception 'add the evidence for % (what you saw, or a screenshot or file)', r->>'scenario';
    end if;
  end loop;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version, 'test_result', 'human', current_user_email(), 'developer',
          (select string_agg(format('%s: %s%s%s', x->>'scenario', x->>'result',
                                    coalesce(' (' || nullif(trim(x->>'note'), '') || ')', ''),
                                    case when jsonb_typeof(x->'attachments') = 'array' and jsonb_array_length(x->'attachments') > 0
                                         then format(' [%s file(s)]', jsonb_array_length(x->'attachments')) else '' end), E'\n')
             from jsonb_array_elements(p_results) x),
          jsonb_build_object('plan', v_dive.test_plan_number, 'results', p_results));
  update ticket_code_dives set pending_action = 'record_tests',
    action_payload = jsonb_build_object('results', p_results, 'by', current_user_email()), updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_record_tests(text, jsonb) from public, anon;
grant execute on function public.code_dive_record_tests(text, jsonb) to authenticated;

-- The AI check found gaps; the reviewer accepts them with a reason (the release then goes on).
create or replace function public.code_dive_accept_evidence(p_dive_id text, p_note text)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'testing' or v_dive.pending_action is not null or v_dive.evidence_gaps is not true then
    raise exception 'there are no evidence gaps to accept';
  end if;
  if lower(coalesce(v_dive.architect_email, '')) <> current_user_email() then
    raise exception 'only the reviewer can accept the evidence gaps';
  end if;
  if coalesce(trim(p_note), '') = '' then raise exception 'say why the evidence is enough'; end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'gate', 'human', current_user_email(), 'architect',
          'Evidence gaps accepted: ' || trim(p_note), jsonb_build_object('evidence_accepted', true, 'note', p_note));
  update ticket_code_dives set pending_action = 'accept_evidence',
    action_payload = jsonb_build_object('note', p_note, 'by', current_user_email()),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_accept_evidence(text, text) from public, anon;
grant execute on function public.code_dive_accept_evidence(text, text) to authenticated;
