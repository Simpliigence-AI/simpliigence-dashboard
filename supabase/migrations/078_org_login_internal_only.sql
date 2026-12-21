-- 078 · Org login for internal Simpliigence tickets only (build plan PR 6, 21 Dec 2026)
-- Client accounts never use a Salesforce org login: their tickets run on the account's GitHub
-- repos (Deep Dive from code). Raghu's org-login path (org deep dive, org build and deploy,
-- saved logins) stays for the Simpliigence-Internal account, the same test as migration 071.
-- The edge functions refuse first; this is the database's own check on the saved logins.
-- Saved client logins are NOT deleted here: once this is applied they can no longer be read.
-- Deleting them is a separate, deliberate step (see the PR).

create or replace function public.is_internal_account(p_account text)
returns boolean language sql immutable set search_path = public, pg_temp as $$
  select lower(regexp_replace(coalesce(p_account, ''), '[\s_-]+', '', 'g')) = 'simpliigenceinternal';
$$;
grant execute on function public.is_internal_account(text) to authenticated, service_role;

-- Save: refuse a login for any account but Simpliigence-Internal. Service role only, as before.
create or replace function public.org_conn_save(
  p_account_name text, p_login_url text, p_username text, p_secret jsonb,
  p_org_id text, p_org_name text, p_saved_by text)
returns void language plpgsql security definer set search_path = public, vault as $$
declare
  k text := lower(trim(p_account_name));
  sid uuid;
begin
  if not public.is_internal_account(p_account_name) then
    raise exception 'Org logins are saved for internal Simpliigence tickets only';
  end if;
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

-- Read: a client account's saved login is never returned, even if one is still stored.
create or replace function public.org_conn_get(p_account_name text)
returns jsonb language sql security definer set search_path = public, vault as $$
  select jsonb_build_object('login_url', c.login_url, 'username', c.sf_username, 'secret', d.decrypted_secret::jsonb)
    from public.concierge_org_connections c
    join vault.decrypted_secrets d on d.id = c.vault_secret_id
   where c.account_key = lower(trim(p_account_name))
     and public.is_internal_account(p_account_name);
$$;

revoke all on function public.org_conn_save(text, text, text, jsonb, text, text, text) from public, anon, authenticated;
revoke all on function public.org_conn_get(text) from public, anon, authenticated;
grant execute on function public.org_conn_save(text, text, text, jsonb, text, text, text) to service_role;
grant execute on function public.org_conn_get(text) to service_role;
