-- 087_ready_summary.sql  (needs 085)
-- The ready-for-production confirmation carries what is being released (Vivin, 23 Dec 2026): the
-- components the fix deploys and the steps agreed for after the deploy. The confirmed summary goes into
-- the internal note and into the ticket's resolution (appended when one is already written).

drop function if exists public.code_dive_ready_for_prod(text, text);

create or replace function public.code_dive_ready_for_prod(p_dive_id text, p_note text default null,
                                                           p_summary text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record; v_email text; v_name text; v_body text; v_summary text := nullif(trim(p_summary), '');
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'prod_approval' or v_dive.pending_action is not null
     or v_dive.ready_for_prod_at is not null then
    raise exception 'the fix is not waiting for the ready-for-production confirmation';
  end if;
  v_email := current_user_email();
  select nullif(trim(full_name), '') into v_name from authorized_users where lower(email) = v_email limit 1;
  v_name := coalesce(v_name, v_email);
  v_body := 'Ready for production. Confirmed by ' || v_name || ' (' || v_email || ') on '
            || to_char(now() at time zone 'America/New_York', 'DD Mon YYYY HH24:MI') || ' ET.'
            || coalesce(E'\nFix: ' || v_dive.fix_pr_url, '')
            || coalesce(E'\n\n' || v_summary, '')
            || coalesce(E'\n\n' || nullif(trim(p_note), ''), '');
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'gate', 'human', v_email, 'approver', v_body,
          jsonb_build_object('ready_for_production', true, 'approve', true, 'name', v_name, 'note', p_note,
                             'summary', v_summary));
  insert into ticket_messages (id, ticket_id, direction, from_email, from_name, body_text, received_at, created_by)
  values (gen_random_uuid()::text, v_dive.ticket_id, 'internal_note', v_email, v_name, v_body, now(), v_email);
  if v_summary is not null then
    update tickets set resolution = case when coalesce(trim(resolution), '') = '' then v_summary
                                         else resolution || E'\n\n' || v_summary end,
                       updated_at = now()
    where id = v_dive.ticket_id;
  end if;
  update ticket_code_dives set
    ready_for_prod_by = v_email, ready_for_prod_name = v_name, ready_for_prod_at = now(),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_ready_for_prod(text, text, text) from public, anon;
grant execute on function public.code_dive_ready_for_prod(text, text, text) to authenticated;
