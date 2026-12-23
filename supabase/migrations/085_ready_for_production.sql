-- 085_ready_for_production.sql  (needs 083)
-- Support tickets end at "ready for production" (Vivin, 23 Dec 2026: "Do not deploy to prod by any chance").
-- After testing passes and the fix is merged, the worker stops at prod_approval with no production check.
-- 1. A person confirms the fix is ready for production: their name is stamped on the dive, a gate event is
--    recorded, and an internal note is posted on the ticket. Nothing is sent to any org or to the client.
-- 2. Then anyone with access can ask for the deploy. The worker runs the production check as part of it
--    (rollback copy, drift, validation with tests) and deploys only with no drift and a passed validation;
--    otherwise the ticket stops on the existing approval card. The worker refuses all of it unless
--    PROD_MODE=deploy is set on Render.

alter table public.ticket_code_dives
  add column if not exists ready_for_prod_by text,
  add column if not exists ready_for_prod_name text,
  add column if not exists ready_for_prod_at timestamptz;

create or replace function public.code_dive_ready_for_prod(p_dive_id text, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record; v_email text; v_name text; v_body text;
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
            || coalesce(E'\n' || nullif(trim(p_note), ''), '');
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'gate', 'human', v_email, 'approver', v_body,
          jsonb_build_object('ready_for_production', true, 'approve', true, 'name', v_name, 'note', p_note));
  insert into ticket_messages (id, ticket_id, direction, from_email, from_name, body_text, received_at, created_by)
  values (gen_random_uuid()::text, v_dive.ticket_id, 'internal_note', v_email, v_name, v_body, now(), v_email);
  update ticket_code_dives set
    ready_for_prod_by = v_email, ready_for_prod_name = v_name, ready_for_prod_at = now(),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_ready_for_prod(text, text) from public, anon;
grant execute on function public.code_dive_ready_for_prod(text, text) to authenticated;

create or replace function public.code_dive_deploy_ready(p_dive_id text, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'prod_approval' or v_dive.pending_action is not null
     or v_dive.ready_for_prod_at is null or v_dive.prod_validation_ok is not null then
    raise exception 'confirm the fix is ready for production first';
  end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'gate', 'human', current_user_email(), 'approver',
          'Production deploy requested (checked for drift and validated first)' || coalesce(': ' || nullif(trim(p_note), ''), ''),
          jsonb_build_object('production', true, 'approve', true, 'after_ready', true, 'note', p_note));
  update ticket_code_dives set pending_action = 'deploy_prod',
    action_payload = jsonb_build_object('note', p_note, 'by', current_user_email(), 'after_ready', true),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_deploy_ready(text, text) from public, anon;
grant execute on function public.code_dive_deploy_ready(text, text) to authenticated;
