-- 055_code_dive_consent_retry.sql
-- The ADLC engine sends a client's code to the model provider only when the client's written
-- consent is recorded (who recorded it, the day, and optionally the agreement's reference; the
-- agreement itself is not stored). Recorded per Concierge account by a signed-in person.
-- Retry: after a worker error, any authorized user can ask for the failed step again.

alter table public.concierge_accounts
  add column if not exists dd_consent_by text,
  add column if not exists dd_consent_on date,
  add column if not exists dd_consent_ref text;

create or replace function public.code_dive_record_consent(p_account_name text, p_on date, p_ref text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  if p_on is null or p_on > current_date then raise exception 'give the day the consent was given'; end if;
  update concierge_accounts set dd_consent_by = current_user_email(), dd_consent_on = p_on,
    dd_consent_ref = nullif(trim(p_ref), '')
  where lower(trim(name)) = lower(trim(p_account_name));
  if not found then raise exception 'no Concierge account named %', p_account_name; end if;
end $$;

create or replace function public.code_dive_retry(p_dive_id text)
returns void language plpgsql security definer set search_path = public as $$
declare v_ev record;
begin
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select e.* into v_ev from ticket_code_dive_events e
   where e.dive_id = p_dive_id and e.kind = 'error' order by e.created_at desc limit 1;
  if not found or coalesce(v_ev.data->>'action', '') = '' then raise exception 'nothing to retry'; end if;
  update ticket_code_dives set pending_action = v_ev.data->>'action',
    action_payload = coalesce(v_ev.data->'payload', '{}'::jsonb), error = null, claimed_at = null,
    updated_at = now()
  where id = p_dive_id and pending_action is null and error is not null;
  if not found then raise exception 'this deep dive has no failed step waiting'; end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, body_md)
  select id, version, 'context', 'human', current_user_email(), 'Retried the failed step'
  from ticket_code_dives where id = p_dive_id;
end $$;

grant execute on function public.code_dive_record_consent(text, date, text) to authenticated;
grant execute on function public.code_dive_retry(text) to authenticated;
