-- 088_account_management.sql
-- Account Management (Delivery group): one page per client account, moved in from Raghu's Project Hub.
-- The pages hold client pricing and contacts, and this repo and its built site are public, so the content
-- lives only in the database. Read and write need an active admin who may also view financials.

create or replace function public.can_manage_accounts()
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.authorized_users au
                  where lower(au.email) = public.current_user_email_lc()
                    and au.role = 'admin'
                    and coalesce(au.active, true)
                    -- owners always count as financials viewers, as in OwnerOnly.tsx
                    and (coalesce(au.can_view_financials, false)
                         or lower(au.email) in ('raghu.seetharam@simpliigence.com', 'raghu@simpliigence.com')));
$$;
revoke all on function public.can_manage_accounts() from public, anon;
grant execute on function public.can_manage_accounts() to authenticated, service_role;

create table if not exists public.account_pages (
  key          text primary key check (key ~ '^[a-z0-9]+$'),
  tab_label    text not null,
  name         text not null,
  position     int  not null default 100,
  status_label text not null default '',
  status_tone  text not null default 'todo' check (status_tone in ('ok', 'warn', 'bad', 'todo')),
  summary      text not null default '',
  as_of        date not null,
  updated_at   timestamptz not null default now()
);

create table if not exists public.account_page_sections (
  account_key text not null references public.account_pages(key) on delete cascade,
  key         text not null check (key ~ '^[a-z0-9]+$'),
  title       text not null,
  position    int  not null default 100,
  body_html   text not null default '',   -- rendered through an allowlist, never as raw HTML
  updated_at  timestamptz not null default now(),
  primary key (account_key, key)
);

alter table public.account_pages enable row level security;
alter table public.account_page_sections enable row level security;
revoke all on public.account_pages, public.account_page_sections from anon;
grant select, insert, update, delete on public.account_pages, public.account_page_sections to authenticated;
grant all on public.account_pages, public.account_page_sections to service_role;

drop policy if exists "Admins with financials" on public.account_pages;
create policy "Admins with financials" on public.account_pages for all to authenticated
  using ((select public.can_manage_accounts())) with check ((select public.can_manage_accounts()));
drop policy if exists "Admins with financials" on public.account_page_sections;
create policy "Admins with financials" on public.account_page_sections for all to authenticated
  using ((select public.can_manage_accounts())) with check ((select public.can_manage_accounts()));
