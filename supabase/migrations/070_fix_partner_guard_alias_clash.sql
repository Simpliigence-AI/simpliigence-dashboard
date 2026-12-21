-- 070 · Fix "column reference b.id is ambiguous" (20 Dec 2026) — applied live 20 Dec.
-- 065's partner_guard lines used a table alias equal to a plpgsql variable (b, x), so approving a
-- Review fix build (review_build_decide) and accepting / dismissing a suggested issue
-- (extracted_issue_decide) failed for everyone. Only the alias changes.
CREATE OR REPLACE FUNCTION public.review_build_decide(p_build text, p_approve boolean, p_note text DEFAULT NULL::text)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $function$
declare b ticket_review_builds; s ticket_review_sessions; me text := review_me();
begin
  perform public.partner_guard(exists (select 1 from public.ticket_review_builds tb where tb.id = p_build and public.partner_session_ok(tb.session_id)));
  if me is null then raise exception 'Sign in as an authorised user'; end if;
  select * into b from ticket_review_builds where id = p_build for update;
  if not found then raise exception 'Build not found'; end if;
  if b.superseded then raise exception 'This build was cleared when an earlier stage changed'; end if;
  if b.status <> 'ready' then raise exception 'This build was already reviewed (%)', b.status; end if;
  select * into s from ticket_review_sessions where id = b.session_id;
  if s.status <> 'open' or s.stage <> 5 then raise exception 'The review is not at the build and deploy stage'; end if;
  if not p_approve and coalesce(trim(p_note), '') = '' then raise exception 'Give a reason when you reject a build'; end if;
  update ticket_review_builds set status = case when p_approve then 'approved' else 'rejected' end,
         reviewed_by = me, reviewed_at = now(), review_note = nullif(trim(coalesce(p_note, '')), '')
   where id = p_build;
  perform review_log(b.session_id, 'human', me, 5::smallint,
    'Human code review: build v' || b.version || case when p_approve then ' approved' else ' rejected' end,
    nullif(trim(coalesce(p_note, '')), ''));
end $function$;

CREATE OR REPLACE FUNCTION public.extracted_issue_decide(p_id text, p_accept boolean, p_criticality text DEFAULT NULL::text, p_owner text DEFAULT NULL::text)
 RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  x extracted_issues;
  who text := coalesce(auth.jwt() ->> 'email', 'unknown');
  new_id text;
begin
  perform public.partner_guard(exists (select 1 from public.extracted_issues ei where ei.id = p_id and (public.partner_project_ok(ei.project_id) or ei.concierge_account_id in (select unnest(public.partner_accounts())))));
  select * into x from extracted_issues where id = p_id for update;
  if not found then raise exception 'Suggestion not found'; end if;
  if x.project_id is not null and not has_tab('project-plans', 'edit') then raise exception 'Project Plans edit access needed'; end if;
  if x.concierge_account_id is not null and not is_authorized_user() then raise exception 'Not authorised'; end if;
  if x.state <> 'suggested' then return x.accepted_issue_id; end if;
  if p_accept then
    new_id := gen_random_uuid()::text;
    if x.project_id is not null then
      insert into delivery_issues (id, project_id, description, owner, due_date, criticality, impact, state, created_by)
      values (new_id, x.project_id, x.description, coalesce(p_owner, x.owner_hint), x.due_hint,
              coalesce(p_criticality, x.criticality),
              'From ' || replace(x.source, '_', ' ') || coalesce(': ' || x.source_title, ''), 'open', who);
    else
      insert into concierge_issues (id, account_id, description, owner, due_date, criticality, created_by)
      values (new_id, x.concierge_account_id, x.description, coalesce(p_owner, x.owner_hint), x.due_hint,
              coalesce(p_criticality, x.criticality), who);
    end if;
  end if;
  update extracted_issues set state = case when p_accept then 'accepted' else 'dismissed' end,
    accepted_issue_id = new_id, decided_by = who, decided_at = now()
  where id = p_id;
  return new_id;
end $function$;
