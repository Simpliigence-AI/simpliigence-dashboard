-- 084_prod_deploy_login.sql  (needs 083)
-- The production login for a client account with no production repo (plan agreed with Vivin, 22 Dec).
-- Used by the ADLC worker for the production steps only (read the listed components, validate,
-- quick deploy, roll back), never for analysis. Kept apart from the org logins of migration 053/078,
-- which stay internal-only.
--   * auth 'password': username + password + security token (Salesforce retires this kind of API
--     login in Summer '27); auth 'jwt': Connected App consumer key + private key (no expiry).
--   * The secret is stored in Supabase Vault. Admins and managers save or remove it; everyone else
--     sees only that one is saved, by whom and when. Only the service role reads the secret.

create table if not exists public.concierge_prod_logins (
  account_key text primary key,                 -- lower(trim(account name))
  account_name text not null,
  login_url text not null,                      -- https://login.salesforce.com or the org's My Domain
  sf_username text not null,
  auth text not null check (auth in ('password', 'jwt')),
  vault_secret_id uuid,
  saved_by text,
  saved_at timestamptz not null default now(),
  last_used_at timestamptz
);
alter table public.concierge_prod_logins enable row level security;
drop policy if exists "Authorized users read" on public.concierge_prod_logins;
create policy "Authorized users read" on public.concierge_prod_logins for select to authenticated
  using (is_authorized_user());
drop policy if exists "Partner scope" on public.concierge_prod_logins;
create policy "Partner scope" on public.concierge_prod_logins as restrictive for all to authenticated
  using (not (select public.is_partner())) with check (not (select public.is_partner()));
revoke all on public.concierge_prod_logins from anon, authenticated;
grant select (account_key, account_name, login_url, sf_username, auth, saved_by, saved_at, last_used_at)
  on public.concierge_prod_logins to authenticated;

create or replace function public.prod_login_save(
  p_account_name text, p_login_url text, p_username text, p_auth text, p_secret jsonb)
returns void language plpgsql security definer set search_path = public, vault as $$
declare k text := lower(trim(p_account_name)); sid uuid; v_url text := lower(trim(p_login_url));
begin
  if not is_authorized_user() or coalesce(current_user_role(), '') not in ('admin', 'manager') then
    raise exception 'only an admin or manager can save a production login';
  end if;
  if k = '' or coalesce(trim(p_username), '') = '' then raise exception 'the account and the username are needed'; end if;
  if v_url !~ '^https://[a-z0-9.-]+\.(salesforce\.com|force\.com)/?$' then
    raise exception 'the login URL must be https://login.salesforce.com or the org''s My Domain';
  end if;
  if v_url like '%test.salesforce.com%' or v_url like '%.sandbox.%' then
    raise exception 'that is a sandbox login URL: this is for the production org';
  end if;
  if p_auth = 'password' then
    if coalesce(p_secret->>'password', '') = '' then raise exception 'the password is needed'; end if;
  elsif p_auth = 'jwt' then
    if coalesce(p_secret->>'client_id', '') = '' or coalesce(p_secret->>'private_key', '') not like '%BEGIN%' then
      raise exception 'the consumer key and the private key (PEM) are needed';
    end if;
  else
    raise exception 'auth is password or jwt';
  end if;
  select vault_secret_id into sid from concierge_prod_logins where account_key = k;
  if sid is not null and exists (select 1 from vault.secrets where id = sid) then
    perform vault.update_secret(sid, p_secret::text);
  else
    sid := vault.create_secret(p_secret::text, 'sf_prod_' || md5(k || clock_timestamp()::text),
                               'Concierge production deploy login for ' || p_account_name);
  end if;
  insert into concierge_prod_logins as c (account_key, account_name, login_url, sf_username, auth, vault_secret_id, saved_by, saved_at)
  values (k, trim(p_account_name), rtrim(v_url, '/'), trim(p_username), p_auth, sid, current_user_email(), now())
  on conflict (account_key) do update set account_name = excluded.account_name, login_url = excluded.login_url,
    sf_username = excluded.sf_username, auth = excluded.auth, vault_secret_id = excluded.vault_secret_id,
    saved_by = excluded.saved_by, saved_at = now();
end $$;
revoke all on function public.prod_login_save(text, text, text, text, jsonb) from public, anon;
grant execute on function public.prod_login_save(text, text, text, text, jsonb) to authenticated;

create or replace function public.prod_login_remove(p_account_name text)
returns void language plpgsql security definer set search_path = public, vault as $$
declare sid uuid;
begin
  if not is_authorized_user() or coalesce(current_user_role(), '') not in ('admin', 'manager') then
    raise exception 'only an admin or manager can remove a production login';
  end if;
  delete from concierge_prod_logins where account_key = lower(trim(p_account_name)) returning vault_secret_id into sid;
  if sid is not null then delete from vault.secrets where id = sid; end if;
end $$;
revoke all on function public.prod_login_remove(text) from public, anon;
grant execute on function public.prod_login_remove(text) to authenticated;

-- The worker's read (service role only).
create or replace function public.prod_login_get(p_account_name text)
returns jsonb language plpgsql security definer set search_path = public, vault as $$
declare v jsonb;
begin
  select jsonb_build_object('login_url', c.login_url, 'username', c.sf_username, 'auth', c.auth,
                            'secret', d.decrypted_secret::jsonb)
    into v
    from concierge_prod_logins c join vault.decrypted_secrets d on d.id = c.vault_secret_id
   where c.account_key = lower(trim(p_account_name));
  if v is not null then
    update concierge_prod_logins set last_used_at = now() where account_key = lower(trim(p_account_name));
  end if;
  return v;
end $$;
revoke all on function public.prod_login_get(text) from public, anon, authenticated;
grant execute on function public.prod_login_get(text) to service_role;
