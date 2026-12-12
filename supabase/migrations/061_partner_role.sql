-- 061 — Partner role (outside delivery partners, first: Fondation de France).
--
-- role='partner' in authorized_users gets the delivery surface (Concierge,
-- Current Projects, Project Plans, Delivery Home, Candidates, own time), scoped
-- to the Concierge accounts listed for them in partner_scope, and nothing
-- commercial or people-related. Existing permissive policies are left as they
-- are; the RESTRICTIVE policies below are ANDed on top of them and are a no-op
-- for anyone who is not a partner, so staff access does not change.

-- 1. Allow the role. Partners are never admins and never see financials.
alter table public.authorized_users drop constraint if exists authorized_users_role_check;
alter table public.authorized_users
  add constraint authorized_users_role_check check (role = any (array['admin','manager','employee','partner']));
alter table public.authorized_users drop constraint if exists authorized_users_partner_not_admin;
alter table public.authorized_users
  add constraint authorized_users_partner_not_admin
  check (role is distinct from 'partner' or (coalesce(is_admin, false) = false and coalesce(can_view_financials, false) = false));

-- 2. Which Concierge accounts each partner may see.
create table if not exists public.partner_scope (
  email                text not null,
  concierge_account_id text not null references public.concierge_accounts(id) on delete cascade,
  created_at           timestamptz not null default now(),
  created_by           text,
  primary key (email, concierge_account_id)
);
alter table public.partner_scope enable row level security;
drop policy if exists "Admins manage partner scope" on public.partner_scope;
create policy "Admins manage partner scope" on public.partner_scope
  for all to authenticated
  using (current_user_role() = 'admin') with check (current_user_role() = 'admin');
drop policy if exists "Partner reads own scope" on public.partner_scope;
create policy "Partner reads own scope" on public.partner_scope
  for select to authenticated
  using (lower(email) = current_user_email_lc());

-- 3. Helpers (SECURITY DEFINER so they read the base tables, not the caller's filtered view).
create or replace function public.is_partner()
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select exists (select 1 from public.authorized_users au
                  where lower(au.email) = public.current_user_email_lc() and au.role = 'partner');
$$;

create or replace function public.partner_accounts()
returns text[] language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select coalesce(array_agg(ps.concierge_account_id), '{}')
    from public.partner_scope ps where lower(ps.email) = public.current_user_email_lc();
$$;

create or replace function public.partner_ticket_ok(p_ticket_id text)
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select exists (select 1 from public.tickets t
                  where t.id = p_ticket_id and t.account_id in (select unnest(public.partner_accounts())));
$$;

create or replace function public.partner_session_ok(p_session_id text)
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select exists (select 1 from public.ticket_review_sessions s
                  where s.id::text = p_session_id and public.partner_ticket_ok(s.ticket_id));
$$;

create or replace function public.partner_dive_ok(p_dive_id text)
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select exists (select 1 from public.ticket_code_dives d
                  where d.id::text = p_dive_id and public.partner_ticket_ok(d.ticket_id));
$$;

create or replace function public.partner_project_ok(p_project_id text)
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select exists (select 1 from public.delivery_projects dp
                   join public.delivery_accounts da on da.id = dp.account_id
                  where dp.id = p_project_id and da.concierge_account_id in (select unnest(public.partner_accounts())));
$$;

create or replace function public.partner_pipeline_ok(p_pipeline_id text)
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select exists (select 1 from public.delivery_projects dp
                   join public.delivery_accounts da on da.id = dp.account_id
                  where dp.pipeline_project_id = p_pipeline_id and da.concierge_account_id in (select unnest(public.partner_accounts())));
$$;

-- 4. Scoped tables: a partner sees and writes only rows of their accounts.
do $$
declare r record;
begin
  for r in select * from (values
    ('concierge_accounts',          'id in (select unnest(public.partner_accounts()))'),
    ('concierge_account_documents', 'account_id in (select unnest(public.partner_accounts()))'),
    ('concierge_account_profile',   'account_id in (select unnest(public.partner_accounts()))'),
    ('concierge_features',          'account_id in (select unnest(public.partner_accounts()))'),
    ('concierge_checkins',          'account_id in (select unnest(public.partner_accounts()))'),
    ('concierge_issues',            'account_id in (select unnest(public.partner_accounts()))'),
    ('concierge_org_connections',   'account_key in (select unnest(public.partner_accounts()))'),
    ('tickets',                     'account_id in (select unnest(public.partner_accounts()))'),
    ('ticket_messages',             'public.partner_ticket_ok(ticket_id)'),
    ('ticket_attachments',          'public.partner_ticket_ok(ticket_id)'),
    ('ticket_time_entries',         'public.partner_ticket_ok(ticket_id)'),
    ('ticket_incident_analyses',    'public.partner_ticket_ok(ticket_id)'),
    ('ticket_fix_reviews',          'public.partner_ticket_ok(ticket_id)'),
    ('ticket_org_analyses',         'public.partner_ticket_ok(ticket_id)'),
    ('ticket_code_dives',           'public.partner_ticket_ok(ticket_id)'),
    ('ticket_review_sessions',      'public.partner_ticket_ok(ticket_id)'),
    ('review_kb_entries',           'public.partner_ticket_ok(ticket_id)'),
    ('ticket_code_dive_events',     'public.partner_dive_ok(dive_id::text)'),
    ('ticket_review_items',         'public.partner_session_ok(session_id::text)'),
    ('ticket_review_events',        'public.partner_session_ok(session_id::text)'),
    ('ticket_review_docs',          'public.partner_session_ok(session_id::text)'),
    ('ticket_review_builds',        'public.partner_session_ok(session_id::text)'),
    ('ticket_review_deploys',       'public.partner_session_ok(session_id::text)'),
    ('delivery_accounts',           'concierge_account_id in (select unnest(public.partner_accounts()))'),
    ('delivery_projects',           'public.partner_project_ok(id)'),
    ('delivery_ai_jobs',            'public.partner_project_ok(project_id)'),
    ('delivery_audit',              'public.partner_project_ok(project_id)'),
    ('delivery_baselines',          'public.partner_project_ok(project_id)'),
    ('delivery_change_requests',    'public.partner_project_ok(project_id)'),
    ('delivery_checkins',           'public.partner_project_ok(project_id)'),
    ('delivery_document_feedback',  'public.partner_project_ok(project_id)'),
    ('delivery_document_text',      'public.partner_project_ok(project_id)'),
    ('delivery_documents',          'public.partner_project_ok(project_id)'),
    ('delivery_features',           'public.partner_project_ok(project_id)'),
    ('delivery_issues',             'public.partner_project_ok(project_id)'),
    ('delivery_requests',           'public.partner_project_ok(project_id)'),
    ('delivery_story_sets',         'public.partner_project_ok(project_id)'),
    ('delivery_tasks',              'public.partner_project_ok(project_id)'),
    ('delivery_user_stories',       'public.partner_project_ok(project_id)'),
    ('delivery_calendar_events',    '(public.partner_project_ok(project_id) or concierge_account_id in (select unnest(public.partner_accounts())))'),
    ('extracted_issues',            '(public.partner_project_ok(project_id) or concierge_account_id in (select unnest(public.partner_accounts())))'),
    ('ado_work_items',              'public.partner_project_ok(plan_id)'),
    ('pipeline_projects',           'public.partner_pipeline_ok(id)')
  ) as v(tbl, expr) loop
    if to_regclass('public.' || r.tbl) is not null then
      execute format('drop policy if exists "Partner scope" on public.%I', r.tbl);
      execute format(
        'create policy "Partner scope" on public.%I as restrictive for all to authenticated using (not (select public.is_partner()) or %s) with check (not (select public.is_partner()) or %s)',
        r.tbl, r.expr, r.expr);
    end if;
  end loop;
end $$;

-- 5. Staff directory: a partner sees only their own row.
drop policy if exists "Partner sees own user row only" on public.authorized_users;
create policy "Partner sees own user row only" on public.authorized_users
  as restrictive for select to authenticated
  using (not (select public.is_partner()) or lower(email) = public.current_user_email_lc());

-- 6. Commercial, sales, staffing and people tables: no partner access at all.
do $$
declare t text;
begin
  foreach t in array array[
    'concierge_billing', 'concierge_fixed_billing', 'concierge_upsell_backlog', 'concierge_ignored_senders',
    'account_action_items', 'account_client_contacts', 'account_connects', 'account_csat',
    'account_innovations', 'account_opportunities', 'account_projects', 'account_research', 'accounts',
    'salesforce_opportunities', 'salesforce_account_link', 'sf_pipeline_snapshots', 'sf_sync_runs',
    'sales_plan_signals', 'sales_plan_snapshots', 'sales_plan_state', 'sales_plan_v2_state',
    'gtm_accounts', 'gtm_actions', 'gtm_contacts', 'pipeline_sows',
    'presales_activities', 'presales_meetings', 'presales_reminder_sends', 'financial_settings',
    'india_staffing_accounts', 'india_staffing_requisitions', 'india_staffing_statuses', 'india_staffing_history',
    'us_staffing_accounts', 'us_staffing_requisitions', 'us_staffing_account_contacts',
    'tnm_accounts', 'tnm_account_contacts', 'staffing_requests', 'hiring_forecast_config',
    'open_bench_resources', 'open_bench_updates', 'vendors', 'vendor_outreach',
    'demand_email_intake', 'demand_intake_subscriptions', 'demand_intake_config', 'jd_shares', 'screenings',
    'candidate_calls', 'call_templates', 'dialer_calls',
    'team_members', 'leave_allocations', 'leave_requests', 'leave_audit', 'leave_accrual_runs',
    'india_roster', 'us_roster', 'us_roster_assignments', 'forecast_assignments', 'forecast_meta', 'actual_hours',
    'project_team_pods', 'delivery_calendar_mailboxes',
    'checkin_functions', 'checkin_kpis', 'checkin_owners', 'checkin_scopes', 'checkin_templates',
    'checkin_members', 'checkin_scorecard_kpis', 'checkins', 'checkin_targets', 'checkin_updates', 'checkin_audit',
    'user_page_access', 'user_tab_permissions', 'time_entry_audit', 'ta_daily_log', 'timesheet_documents',
    'portal_users', 'portal_grants', 'portal_sessions', 'portal_events',
    'graph_subscriptions', 'desk_ignored_senders', 'zoho_token_cache', 'twilio_runtime_key'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop policy if exists "No partner access" on public.%I', t);
      execute format(
        'create policy "No partner access" on public.%I as restrictive for all to authenticated using (not (select public.is_partner())) with check (not (select public.is_partner()))',
        t);
    end if;
  end loop;
end $$;

-- 7. Storage: partners read only files behind rows they can see, upload only to
--    the delivery buckets, and nothing else (recordings, SOWs, backups...).
drop policy if exists "Partner storage scope" on storage.objects;
create policy "Partner storage scope" on storage.objects
  as restrictive for all to authenticated
  using (
    not (select public.is_partner())
    or bucket_id in ('user-avatars', 'candidate-resumes')
    or (bucket_id = 'ticket-attachments' and exists (select 1 from public.ticket_attachments a where a.storage_path = objects.name))
    or (bucket_id = 'concierge-docs'     and exists (select 1 from public.concierge_account_documents d where d.storage_path = objects.name))
    or (bucket_id = 'delivery-documents' and exists (select 1 from public.delivery_documents d where d.storage_path = objects.name))
  )
  with check (
    not (select public.is_partner())
    or bucket_id in ('ticket-attachments', 'concierge-docs', 'delivery-documents', 'user-avatars')
  );

-- 8. Pickers that bypass RLS: never hand a partner the staff list or other projects.
create or replace function public.delivery_people()
returns table(email text, full_name text)
language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select u.email, coalesce(u.full_name, split_part(u.email, '@', 1))
    from authorized_users u
   where coalesce(u.active, true)
     and u.email ilike '%@simpliigence.com'
     and u.role is distinct from 'partner'
     and has_tab('project-plans', 'view')
     and not (select public.is_partner())
   order by 2
$$;

create or replace function public.delivery_pipeline_options()
returns table(id text, name text, status text, start_date text, end_date text, linked_to text)
language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select p.id, p.name, p.status, p.start_date, p.end_date, d.id
    from pipeline_projects p
    left join delivery_projects d on d.pipeline_project_id = p.id
   where has_tab('project-plans', 'edit')
     and (not (select public.is_partner()) or public.partner_pipeline_ok(p.id))
   order by (d.id is not null), lower(p.name)
$$;
