-- 064: Raghu (12 Dec) — the partner gets My Time + Leave like an India employee
-- (own records only) and a working Dialer (own calls only). Swap the blanket
-- "No partner access" on these tables for own-row restrictive policies.
drop policy if exists "No partner access" on public.leave_requests;
create policy "Partner own rows" on public.leave_requests as restrictive for all to authenticated
  using (not (select public.is_partner()) or lower(employee_email) = (select public.current_user_email_lc()))
  with check (not (select public.is_partner()) or lower(employee_email) = (select public.current_user_email_lc()));

drop policy if exists "No partner access" on public.leave_allocations;
create policy "Partner own rows" on public.leave_allocations as restrictive for all to authenticated
  using (not (select public.is_partner()) or lower(employee_email) = (select public.current_user_email_lc()))
  with check (not (select public.is_partner()));

drop policy if exists "No partner access" on public.leave_audit;
create policy "Partner own rows" on public.leave_audit as restrictive for all to authenticated
  using (not (select public.is_partner()) or lower(actor_email) = (select public.current_user_email_lc()))
  with check (not (select public.is_partner()) or lower(actor_email) = (select public.current_user_email_lc()));

drop policy if exists "No partner access" on public.dialer_calls;
create policy "Partner own rows" on public.dialer_calls as restrictive for all to authenticated
  using (not (select public.is_partner()) or lower(placed_by) = (select public.current_user_email_lc()))
  with check (not (select public.is_partner()) or lower(placed_by) = (select public.current_user_email_lc()));
-- twilio_runtime_key stays blocked: it holds a secret; the dialer gets its token from an edge function.
