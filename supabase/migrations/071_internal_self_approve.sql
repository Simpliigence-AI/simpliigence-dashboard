-- 071 · Review fix: reviewer self-approval on internal tickets (20 Dec 2026, Raghu's call)
-- On a ticket whose account is Simpliigence-Internal and with NO approver named, the reviewer may
-- approve production themselves. It is recorded as self-approved (prod_ref prefixed, audit line says so).
-- Client tickets, and any review with a named approver, keep the four-eyes rule unchanged.
create or replace function public.review_approve_production(p_session text, p_ref text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare s ticket_review_sessions; me text := review_me(); internal boolean; self boolean := false;
begin
  perform public.partner_guard(public.partner_session_ok(p_session));
  if me is null then raise exception 'Sign in as an authorised user'; end if;
  select * into s from ticket_review_sessions where id = p_session for update;
  if not found then raise exception 'Review not found'; end if;
  if s.status = 'archived' then raise exception 'This review is archived'; end if;
  select lower(regexp_replace(coalesce(t.account, ''), '[\s_-]+', '', 'g')) = 'simpliigenceinternal' into internal
    from tickets t where t.id = s.ticket_id;
  if s.approver_email is null then
    if coalesce(internal, false) and me = lower(s.reviewer_email) then self := true;
    else raise exception 'No production approver is named on this review'; end if;
  else
    if lower(s.approver_email) <> me then raise exception 'Only the approver (%) can unlock production', s.approver_email; end if;
    if me = lower(s.reviewer_email) then raise exception 'The reviewer cannot approve their own change for production'; end if;
  end if;
  if s.stage < 6 or s.deploy_status <> 'succeeded' then
    raise exception 'Production can be approved only after a successful sandbox deployment or production validation, at stage 6'; end if;
  if coalesce(trim(p_ref), '') = '' then raise exception 'Give the change approval reference (CAB or client sign-off)'; end if;
  update ticket_review_sessions set prod_status = 'approved', prod_approved_by = me, prod_approved_at = now(),
         prod_ref = case when self then 'Self-approved (internal): ' else '' end || trim(p_ref), updated_at = now()
   where id = p_session;
  perform review_log(p_session, 'human', me, 5::smallint,
    case when self then 'Production promotion SELF-APPROVED by the reviewer (internal ticket)' else 'Production promotion approved' end,
    trim(p_ref));
end $$;
