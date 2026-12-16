-- 065: full partner audit (Raghu, 12 Dec: "they should not be able to pull any
-- data from the system besides what is shown to them").
-- 1) Block six internal tables the partner could still read.
-- 2) Candidates: partners read a narrow view (no contact, pay, recruiter or
--    client fields); the full table is closed to them.
-- 3) Every SECURITY DEFINER function a signed-in user can call gets a partner
--    guard: blocked outright, or allowed only for FDF-scoped ids.

-- 1 ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['extraction_runs','resume_email_intake','sync_config','sync_status',
                           'delivery_settings','concierge_home_settings','india_staffing_candidates'] loop
    execute format('drop policy if exists "No partner access" on public.%I', t);
    execute format('create policy "No partner access" on public.%I as restrictive for all to authenticated using (not (select public.is_partner())) with check (not (select public.is_partner()))', t);
  end loop;
end $$;

-- 2 ---------------------------------------------------------------------------
create or replace view public.partner_candidates with (security_invoker = false) as
  select c.id, c.name, c.experience, c.years_of_experience, c.skills, c.profile_summary,
         c.location, c.availability, c.notice_period_days, c.willing_to_relocate,
         c.resume_filename, c.resume_url, c.resume_uploaded_at, c.parsed_at, c.created_at, c.updated_at
    from public.india_staffing_candidates c
   where public.is_partner();
revoke all on public.partner_candidates from anon;
grant select on public.partner_candidates to authenticated;

-- 3 ---------------------------------------------------------------------------
create or replace function public.partner_guard(p_ok boolean) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_partner() and not coalesce(p_ok, false) then
    raise exception 'Not available for partner accounts' using errcode = '42501';
  end if;
end $$;
revoke all on function public.partner_guard(boolean) from public, anon;
grant execute on function public.partner_guard(boolean) to authenticated;

do $$
declare
  g record;
  f record;
  body text;
begin
  for g in select * from (values
    -- blocked for partners
    ('accrue_monthly_al', 'false'), ('capture_sf_pipeline', 'false'),
    ('checkin_add_kpi', 'false'), ('checkin_add_member', 'false'), ('checkin_open', 'false'),
    ('code_dive_record_consent', 'false'), ('code_dive_set_account_defaults', 'false'),
    ('concierge_home_set_settings', 'false'), ('delivery_calendar_set_keywords', 'false'),
    ('delivery_set_ado_link', 'false'), ('find_candidate_duplicates', 'false'),
    ('get_india_staffing_feed', 'false'), ('hub_kpi_demand', 'false'),
    ('increment_ignored_sender', 'false'), ('org_conn_forget', 'false'),
    ('portal_set_password', 'false'), ('reconcile_user_page_access', 'false'),
    ('salesforce_sync_start', 'false'), ('salesforce_sync_status', 'false'),
    -- incident analysis (code dives) on FDF tickets only
    ('code_dive_add_context', 'public.partner_dive_ok(p_dive_id)'),
    ('code_dive_decide', 'public.partner_dive_ok(p_dive_id)'),
    ('code_dive_open_role', 'public.partner_dive_ok(p_dive_id)'),
    ('code_dive_retry', 'public.partner_dive_ok(p_dive_id)'),
    ('code_dive_set_owners', 'public.partner_dive_ok(p_dive_id)'),
    ('code_dive_set_scope', 'public.partner_dive_ok(p_dive_id)'),
    ('code_dive_org_rerun', 'public.partner_dive_ok(p_dive_id) and exists (select 1 from public.ticket_org_analyses a where a.id = p_analysis_id and public.partner_ticket_ok(a.ticket_id))'),
    ('code_dive_use_existing', 'public.partner_dive_ok(p_dive_id) and exists (select 1 from public.ticket_org_analyses a where a.id = p_analysis_id and public.partner_ticket_ok(a.ticket_id))'),
    ('code_dive_start', 'public.partner_ticket_ok(p_ticket_id)'),
    ('code_dive_start_org', 'public.partner_ticket_ok(p_ticket_id) and exists (select 1 from public.ticket_org_analyses a where a.id = p_analysis_id and public.partner_ticket_ok(a.ticket_id))'),
    -- project plans: FDF plan only
    ('delivery_add_to_current_projects', 'public.partner_project_ok(p_project_id)'),
    ('delivery_push_to_pipeline', 'public.partner_project_ok(p_project_id)'),
    ('delivery_shift_plan', 'public.partner_project_ok(p_project_id)'),
    ('delivery_save_story_set', 'public.partner_project_ok(p_project_id)'),
    ('delivery_set_project_tm', 'public.partner_pipeline_ok(p_pipeline_id)'),
    ('delivery_calendar_tag', 'public.partner_project_ok(p_project_id) and exists (select 1 from public.delivery_calendar_events e where e.id = p_event_id and (public.partner_project_ok(e.project_id) or e.concierge_account_id in (select unnest(public.partner_accounts()))))'),
    ('delivery_cr_decide', 'exists (select 1 from public.delivery_change_requests c where c.id = p_cr_id and public.partner_project_ok(c.project_id))'),
    ('delivery_restore_story_set', 'exists (select 1 from public.delivery_story_sets s where s.id = p_set_id and public.partner_project_ok(s.project_id))'),
    ('extracted_issue_decide', 'exists (select 1 from public.extracted_issues x where x.id = p_id and (public.partner_project_ok(x.project_id) or x.concierge_account_id in (select unnest(public.partner_accounts()))))'),
    -- fix review on FDF tickets only
    ('review_add_test', 'public.partner_session_ok(p_session)'),
    ('review_approve_production', 'public.partner_session_ok(p_session)'),
    ('review_record_deploy', 'public.partner_session_ok(p_session)'),
    ('review_request_build', 'public.partner_session_ok(p_session)'),
    ('review_request_document', 'public.partner_session_ok(p_session)'),
    ('review_retry', 'public.partner_session_ok(p_session)'),
    ('review_set_context', 'public.partner_session_ok(p_session)'),
    ('review_set_people', 'public.partner_session_ok(p_session)'),
    ('review_submit', 'public.partner_session_ok(p_session)'),
    ('review_start', 'public.partner_ticket_ok(p_ticket)'),
    ('review_decide', 'exists (select 1 from public.ticket_review_items i where i.id = p_item and public.partner_session_ok(i.session_id))'),
    ('review_build_decide', 'exists (select 1 from public.ticket_review_builds b where b.id = p_build and public.partner_session_ok(b.session_id))')
  ) v(fn, expr) loop
    for f in
      select p.oid, p.prosrc, l.lanname, pg_get_functiondef(p.oid) def
        from pg_proc p join pg_language l on l.oid = p.prolang
       where p.pronamespace = 'public'::regnamespace and p.proname = g.fn
    loop
      if f.prosrc ~ 'partner_guard' then continue; end if;
      if f.lanname = 'plpgsql' then
        body := regexp_replace(f.prosrc, '\mbegin\M', 'begin' || E'\n  perform public.partner_guard(' || g.expr || ');', 'i');
      elsif f.lanname = 'sql' then
        body := E'\n  select public.partner_guard(' || g.expr || ');' || f.prosrc;
      else
        raise exception 'unexpected language % for %', f.lanname, g.fn;
      end if;
      if body = f.prosrc then raise exception 'guard not inserted into %', g.fn; end if;
      execute replace(f.def, f.prosrc, body);
    end loop;
  end loop;
end $$;
