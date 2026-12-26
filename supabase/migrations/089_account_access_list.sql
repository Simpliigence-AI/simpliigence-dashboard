-- 089_account_access_list.sql  (needs 088)
-- Account Management is visible to a named list, not to every admin with financials (Raghu, 26 Dec 2026).
-- The owner logins always have access and are the only ones who can change the list or edit the pages.

create or replace function public.is_cockpit_owner()
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.authorized_users au
                  where lower(au.email) = public.current_user_email_lc()
                    and coalesce(au.active, true)
                    and lower(au.email) in ('raghu.seetharam@simpliigence.com', 'raghu@simpliigence.com'));
$$;

create table if not exists public.account_page_access (
  email    text primary key check (email = lower(email) and email like '%_@_%'),
  added_by text not null default public.current_user_email_lc(),
  added_at timestamptz not null default now()
);
alter table public.account_page_access enable row level security;
revoke all on public.account_page_access from anon, authenticated;
grant select, insert, delete on public.account_page_access to authenticated;
grant all on public.account_page_access to service_role;
drop policy if exists "Owner manages the list" on public.account_page_access;
create policy "Owner manages the list" on public.account_page_access for all to authenticated
  using ((select public.is_cockpit_owner())) with check ((select public.is_cockpit_owner()));

-- On the list, and an active Cockpit user who is not an outside partner.
create or replace function public.can_view_accounts()
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select public.is_cockpit_owner()
      or exists (select 1 from public.authorized_users au
                   join public.account_page_access a on a.email = lower(au.email)
                  where lower(au.email) = public.current_user_email_lc()
                    and coalesce(au.active, true)
                    and au.role is distinct from 'partner');
$$;

revoke all on function public.is_cockpit_owner(), public.can_view_accounts() from public, anon;
grant execute on function public.is_cockpit_owner(), public.can_view_accounts() to authenticated, service_role;

drop policy if exists "Admins with financials" on public.account_pages;
drop policy if exists "Admins with financials" on public.account_page_sections;
drop policy if exists "Access list reads" on public.account_pages;
drop policy if exists "Access list reads" on public.account_page_sections;
drop policy if exists "Owner edits" on public.account_pages;
drop policy if exists "Owner edits" on public.account_page_sections;
create policy "Access list reads" on public.account_pages for select to authenticated using ((select public.can_view_accounts()));
create policy "Access list reads" on public.account_page_sections for select to authenticated using ((select public.can_view_accounts()));
create policy "Owner edits" on public.account_pages for all to authenticated
  using ((select public.is_cockpit_owner())) with check ((select public.is_cockpit_owner()));
create policy "Owner edits" on public.account_page_sections for all to authenticated
  using ((select public.is_cockpit_owner())) with check ((select public.is_cockpit_owner()));
drop function if exists public.can_manage_accounts();
