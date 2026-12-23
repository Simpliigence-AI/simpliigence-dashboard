-- 086_support_anyone_reviews.sql  (needs 074)
-- Support tickets: anyone with access to the ticket can decide its gates (Vivin, 23 Dec 2026: "it can be
-- anybody"). The gate functions check that the caller is the dive's reviewer (architect_email), so the
-- cockpit first calls this to give the reviewer seat to whoever is acting. The hand-over is recorded, and
-- every decision stays stamped with the person who made it. Story tickets keep their named BA and architect.

create or replace function public.code_dive_take_review(p_dive_id text)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record; v_me text := current_user_email();
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found then raise exception 'no such analysis'; end if;
  if v_dive.flow <> 'support' then raise exception 'only a support ticket''s review can be taken over'; end if;
  if lower(coalesce(v_dive.architect_email, '')) = v_me then return; end if;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version, 'context', 'human', v_me, 'architect',
          'Reviewer: ' || v_me || coalesce(' (was ' || v_dive.architect_email || ')', ''),
          jsonb_build_object('reviewer_from', v_dive.architect_email, 'reviewer_to', v_me));
  update ticket_code_dives set architect_email = v_me, updated_at = now() where id = p_dive_id;
end $$;
revoke all on function public.code_dive_take_review(text) from public, anon;
grant execute on function public.code_dive_take_review(text) to authenticated;
