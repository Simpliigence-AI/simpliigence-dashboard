-- 061 — Partner role (outside delivery partners, first: Fondation de France).
--
-- role='partner' in authorized_users gets the delivery surface (Concierge,
-- Current Projects, Project Plans, Delivery Home, Candidates, own time) and
-- nothing commercial or people-related. Existing permissive policies are left
-- as they are; RESTRICTIVE policies below are ANDed on top of them, so staff
-- access does not change at all.

-- 1. Allow the role.
alter table public.authorized_users drop constraint if exists authorized_users_role_check;
alter table public.authorized_users
  add constraint authorized_users_role_check check (role = any (array['admin','manager','employee','partner']));

-- Partners are never admins and never see financials.
alter table public.authorized_users drop constraint if exists authorized_users_partner_not_admin;
alter table public.authorized_users
  add constraint authorized_users_partner_not_admin
  check (role <> 'partner' or (coalesce(is_admin, false) = false and coalesce(can_view_financials, false) = false));

-- 2. Helper.
create or replace function public.is_partner()
returns boolean
language sql stable security definer
set search_path to 'public', 'pg_temp'
as $$
  select exists (
    select 1 from public.authorized_users au
    where lower(au.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
      and au.role = 'partner'
  );
$$;

-- 3. Staff directory: a partner sees only their own row.
drop policy if exists "Partner sees own user row only" on public.authorized_users;
create policy "Partner sees own user row only" on public.authorized_users
  as restrictive for select to authenticated
  using (not public.is_partner() or lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')));

-- 4. Commercial, sales, staffing and people tables: no partner access at all.
do $$
declare t text;
begin
  foreach t in array array[
    -- commercials / sales
    'concierge_billing', 'concierge_fixed_billing', 'concierge_upsell_backlog',
    'account_action_items', 'account_client_contacts', 'account_connects', 'account_csat',
    'account_innovations', 'account_opportunities', 'account_projects', 'account_research',
    'salesforce_opportunities', 'sf_pipeline_snapshots', 'sf_sync_runs',
    'sales_plan_signals', 'sales_plan_snapshots', 'sales_plan_state', 'sales_plan_v2_state',
    'gtm_accounts', 'gtm_actions', 'gtm_contacts', 'pipeline_sows',
    'presales_activities', 'presales_meetings', 'financial_settings',
    -- staffing / T&M / vendors / dialer
    'india_staffing_accounts', 'india_staffing_requisitions', 'india_staffing_statuses', 'india_staffing_history',
    'us_staffing_accounts', 'us_staffing_requisitions', 'us_staffing_account_contacts',
    'tnm_accounts', 'tnm_account_contacts', 'staffing_requests', 'hiring_forecast_config',
    'open_bench_resources', 'open_bench_updates', 'vendors', 'vendor_outreach',
    'demand_email_intake', 'jd_shares', 'screenings', 'candidate_calls', 'call_templates', 'dialer_calls',
    -- people
    'team_members', 'leave_allocations', 'leave_requests', 'leave_audit',
    'india_roster', 'us_roster', 'us_roster_assignments', 'forecast_assignments', 'actual_hours',
    'checkin_functions', 'checkin_kpis', 'checkin_owners', 'checkin_scopes', 'checkin_templates',
    'checkin_members', 'checkin_scorecard_kpis', 'checkins', 'checkin_targets', 'checkin_updates', 'checkin_audit',
    'user_page_access', 'time_entry_audit', 'ta_daily_log'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop policy if exists "No partner access" on public.%I', t);
      execute format(
        'create policy "No partner access" on public.%I as restrictive for all to authenticated using (not public.is_partner()) with check (not public.is_partner())',
        t);
    end if;
  end loop;
end $$;
