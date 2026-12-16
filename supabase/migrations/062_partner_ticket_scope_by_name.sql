-- 062 — Partner ticket scope by account name.
-- tickets.account_id points at Account Management (accounts); Concierge-only
-- accounts link their tickets by name (tickets.account = concierge_accounts.name).
-- Scope partner tickets on that name instead of account_id.

create or replace function public.partner_account_names()
returns text[] language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select coalesce(array_agg(lower(trim(ca.name))), '{}')
    from public.concierge_accounts ca
   where ca.id in (select unnest(public.partner_accounts()));
$$;

create or replace function public.partner_ticket_ok(p_ticket_id text)
returns boolean language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select exists (select 1 from public.tickets t
                  where t.id = p_ticket_id
                    and lower(trim(t.account)) in (select unnest(public.partner_account_names())));
$$;

drop policy if exists "Partner scope" on public.tickets;
create policy "Partner scope" on public.tickets
  as restrictive for all to authenticated
  using (not (select public.is_partner()) or lower(trim(account)) in (select unnest(public.partner_account_names())))
  with check (not (select public.is_partner()) or lower(trim(account)) in (select unnest(public.partner_account_names())));
