-- 053_ticket_org_deep_dive.sql
-- "Deep Dive Analysis" on a Concierge ticket: log in to the client's Salesforce
-- org, read its metadata / code / automation / recent setup changes against the
-- ticket, and write a first-pass analysis.
--
-- ticket_org_analyses        one row per run (status running → done | error); the
--                            browser polls it while the edge function works in the
--                            background (runs take longer than the 150 s request limit).
-- concierge_org_connections  saved org logins, one per account. Only non-secret
--                            details live in the table; the username/password/token
--                            payload is encrypted in Supabase Vault and is only ever
--                            read by the edge function on the service role.

create table if not exists public.ticket_org_analyses (
  id text primary key default gen_random_uuid()::text,
  ticket_id text not null references public.tickets(id) on delete cascade,
  status text not null default 'running' check (status in ('running', 'done', 'error')),
  org_id text,
  org_name text,
  org_type text,
  is_sandbox boolean,
  instance_url text,
  sf_username text,
  connection text,                 -- 'saved' | 'entered'
  analysis_md text,
  progress text,                   -- latest step, shown while running
  tool_log jsonb not null default '[]'::jsonb,   -- every read the agent made: tool, input, rows/size
  model text,
  usage jsonb,
  error text,
  extra_context text,
  created_by text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists ticket_org_analyses_ticket_idx
  on public.ticket_org_analyses (ticket_id, created_at desc);

alter table public.ticket_org_analyses enable row level security;
drop policy if exists "Authorized users only" on public.ticket_org_analyses;
create policy "Authorized users only" on public.ticket_org_analyses for all to authenticated
  using (is_authorized_user()) with check (is_authorized_user());
revoke all on public.ticket_org_analyses from anon;
grant select, insert, update, delete on public.ticket_org_analyses to authenticated;

create table if not exists public.concierge_org_connections (
  account_key text primary key,    -- lower(trim(ticket account name))
  account_name text not null,
  login_url text not null,         -- https://login.salesforce.com | https://test.salesforce.com | My Domain
  sf_username text not null,
  vault_secret_id uuid,
  last_org_id text,
  last_org_name text,
  saved_by text,
  saved_at timestamptz not null default now(),
  last_used_at timestamptz
);
alter table public.concierge_org_connections enable row level security;
drop policy if exists "Authorized users read" on public.concierge_org_connections;
create policy "Authorized users read" on public.concierge_org_connections for select to authenticated
  using (is_authorized_user());
revoke all on public.concierge_org_connections from anon;
grant select on public.concierge_org_connections to authenticated;

-- Save (or replace) an account's org login. Service role only (the edge function).
create or replace function public.org_conn_save(
  p_account_name text, p_login_url text, p_username text, p_secret jsonb,
  p_org_id text, p_org_name text, p_saved_by text)
returns void language plpgsql security definer set search_path = public, vault as $$
declare
  k text := lower(trim(p_account_name));
  sid uuid;
begin
  select vault_secret_id into sid from public.concierge_org_connections where account_key = k;
  if sid is not null and exists (select 1 from vault.secrets where id = sid) then
    perform vault.update_secret(sid, p_secret::text);
  else
    sid := vault.create_secret(p_secret::text, 'sf_org_' || md5(k || clock_timestamp()::text),
                               'Concierge org login for ' || p_account_name);
  end if;
  insert into public.concierge_org_connections as c
    (account_key, account_name, login_url, sf_username, vault_secret_id, last_org_id, last_org_name, saved_by, saved_at, last_used_at)
  values (k, trim(p_account_name), p_login_url, p_username, sid, p_org_id, p_org_name, p_saved_by, now(), now())
  on conflict (account_key) do update set
    account_name = excluded.account_name, login_url = excluded.login_url, sf_username = excluded.sf_username,
    vault_secret_id = excluded.vault_secret_id, last_org_id = excluded.last_org_id,
    last_org_name = excluded.last_org_name, saved_by = excluded.saved_by, saved_at = now(), last_used_at = now();
end $$;

-- Read an account's saved login (decrypted). Service role only.
create or replace function public.org_conn_get(p_account_name text)
returns jsonb language sql security definer set search_path = public, vault as $$
  select jsonb_build_object('login_url', c.login_url, 'username', c.sf_username, 'secret', d.decrypted_secret::jsonb)
    from public.concierge_org_connections c
    join vault.decrypted_secrets d on d.id = c.vault_secret_id
   where c.account_key = lower(trim(p_account_name));
$$;

create or replace function public.org_conn_touch(p_account_name text, p_org_id text, p_org_name text)
returns void language sql security definer set search_path = public as $$
  update public.concierge_org_connections
     set last_used_at = now(), last_org_id = coalesce(p_org_id, last_org_id), last_org_name = coalesce(p_org_name, last_org_name)
   where account_key = lower(trim(p_account_name));
$$;

-- Forget an account's saved login. Any authorized user may do this from the ticket.
create or replace function public.org_conn_forget(p_account_name text)
returns void language plpgsql security definer set search_path = public, vault as $$
declare sid uuid;
begin
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  delete from public.concierge_org_connections where account_key = lower(trim(p_account_name))
  returning vault_secret_id into sid;
  if sid is not null then delete from vault.secrets where id = sid; end if;
end $$;

revoke all on function public.org_conn_save(text, text, text, jsonb, text, text, text) from public, anon, authenticated;
revoke all on function public.org_conn_get(text) from public, anon, authenticated;
revoke all on function public.org_conn_touch(text, text, text) from public, anon, authenticated;
grant execute on function public.org_conn_save(text, text, text, jsonb, text, text, text) to service_role;
grant execute on function public.org_conn_get(text) to service_role;
grant execute on function public.org_conn_touch(text, text, text) to service_role;
revoke all on function public.org_conn_forget(text) from public, anon;
grant execute on function public.org_conn_forget(text) to authenticated;
