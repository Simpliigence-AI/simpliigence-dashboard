-- 079 · AI information requests, one by one, and answers kept as internal notes (22 Dec 2026)
-- Build plan item "Internal notes and information requests", as Vivin approved it:
--   * When the code alone cannot answer, the AI raises requests: kind (data / question / file),
--     the question, why the change needs it, and for data a read-only SOQL query a person runs in
--     their own Salesforce session. The AI never runs it and never logs in.
--   * Each request is answered or skipped on its own. An answer (or a skip with its reason) is
--     saved as an internal note on the ticket, which the AI reads on every step.
--   * When no request of the round is open, the step resumes: with the answers (the analysis runs
--     again), or, if every one was skipped, on to the design.
-- Additive: a new table and function, and code_dive_answer_info (the batch answer, kept for a
-- deep dive raised before this) now also saves the answer as an internal note.

create table if not exists public.ticket_ai_requests (
  id text primary key default gen_random_uuid()::text,
  dive_id text not null references public.ticket_code_dives(id) on delete cascade,
  ticket_id text not null references public.tickets(id) on delete cascade,
  round integer not null,                       -- the dive's version when the AI raised it
  kind text not null check (kind in ('data', 'question', 'file')),
  question text not null,
  why text not null default '',
  soql text not null default '',
  status text not null default 'open' check (status in ('open', 'answered', 'skipped')),
  answer text,
  answered_by text,
  answered_at timestamptz,
  note_id text,                                 -- the internal note that holds the answer
  created_at timestamptz not null default now()
);
create index if not exists ticket_ai_requests_dive_idx on public.ticket_ai_requests (dive_id, round, created_at);

-- Read for authorized users (partners only on their accounts' tickets); written by the worker
-- (service role) and the function below.
alter table public.ticket_ai_requests enable row level security;
drop policy if exists "Authorized users read" on public.ticket_ai_requests;
create policy "Authorized users read" on public.ticket_ai_requests for select to authenticated
  using (is_authorized_user());
drop policy if exists "Partner scope" on public.ticket_ai_requests;
create policy "Partner scope" on public.ticket_ai_requests as restrictive for all to authenticated
  using (not (select public.is_partner()) or public.partner_ticket_ok(ticket_id))
  with check (not (select public.is_partner()) or public.partner_ticket_ok(ticket_id));
revoke all on public.ticket_ai_requests from anon, authenticated;
grant select on public.ticket_ai_requests to authenticated;

-- An internal note on the ticket, as the cockpit writes one.
create or replace function public.code_dive_internal_note(p_ticket_id text, p_body text)
returns text language plpgsql security definer set search_path = public as $$
declare v_id text := gen_random_uuid()::text; v_me text := current_user_email();
begin
  insert into ticket_messages (id, ticket_id, direction, from_email, from_name, body_text, received_at, created_by)
  values (v_id, p_ticket_id, 'internal_note', v_me, v_me, p_body, now(), v_me);
  return v_id;
end $$;
revoke all on function public.code_dive_internal_note(text, text) from public, anon, authenticated;

-- The reviewer answers one request, or skips it (a reason is optional).
create or replace function public.code_dive_answer_request(p_request_id text, p_text text, p_skip boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare v_req record; v_dive record; v_note text; v_open int; v_answered int;
begin
  select * into v_req from ticket_ai_requests where id = p_request_id for update;
  if not found then raise exception 'request not found'; end if;
  perform public.partner_guard(public.partner_dive_ok(v_req.dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = v_req.dive_id for update;
  if v_dive.stage <> 'info_request' or v_dive.pending_action is not null then
    raise exception 'the AI is not waiting for information on this ticket';
  end if;
  if lower(coalesce(v_dive.architect_email, '')) <> current_user_email() then
    raise exception 'only the reviewer can answer the AI''s requests';
  end if;
  if v_req.status <> 'open' then raise exception 'this request is already %', v_req.status; end if;
  if not p_skip and coalesce(trim(p_text), '') = '' then
    raise exception 'write the answer, or skip the request';
  end if;

  v_note := public.code_dive_internal_note(v_req.ticket_id,
    'AI information request (' || v_req.kind || '): ' || v_req.question
    || case when v_req.soql <> '' then E'\nSOQL: ' || v_req.soql else '' end
    || case when p_skip then E'\nSkipped' || coalesce(': ' || nullif(trim(p_text), ''), '')
            else E'\nAnswer: ' || trim(p_text) end);
  update ticket_ai_requests set status = case when p_skip then 'skipped' else 'answered' end,
    answer = nullif(trim(p_text), ''), answered_by = current_user_email(), answered_at = now(), note_id = v_note
  where id = p_request_id;
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (v_dive.id, v_dive.version, 'context', 'human', current_user_email(), 'architect',
          case when p_skip then 'Skipped: ' || v_req.question else v_req.question || E'\n\n' || trim(p_text) end,
          jsonb_build_object('info_answer', true, 'skip', p_skip, 'request_id', p_request_id, 'note_id', v_note));

  select count(*) filter (where status = 'open'), count(*) filter (where status = 'answered')
    into v_open, v_answered from ticket_ai_requests where dive_id = v_dive.id and round = v_req.round;
  if v_open = 0 then
    update ticket_code_dives set
      pending_action = case when v_answered > 0 then 'answer_info' else 'skip_info' end,
      action_payload = jsonb_build_object('round', v_req.round, 'by', current_user_email()),
      version = version + 1, updated_at = now()
    where id = v_dive.id;
  end if;
end $$;
revoke all on function public.code_dive_answer_request(text, text, boolean) from public, anon;
grant execute on function public.code_dive_answer_request(text, text, boolean) to authenticated;

-- The batch answer (a deep dive that raised its questions before this) also saves the answer as
-- an internal note, so the AI reads it with the other notes.
create or replace function public.code_dive_answer_info(p_dive_id text, p_text text, p_skip boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare v_dive record; v_note text;
begin
  perform public.partner_guard(public.partner_dive_ok(p_dive_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_dive from ticket_code_dives where id = p_dive_id for update;
  if not found or v_dive.stage <> 'info_request' or v_dive.pending_action is not null then
    raise exception 'the AI is not waiting for information on this ticket';
  end if;
  if lower(coalesce(v_dive.architect_email, '')) <> current_user_email() then
    raise exception 'only the reviewer can answer the AI''s questions';
  end if;
  if not p_skip and coalesce(trim(p_text), '') = '' then
    raise exception 'write the answer, or skip the questions';
  end if;
  v_note := public.code_dive_internal_note(v_dive.ticket_id,
    case when p_skip then 'AI questions skipped' || coalesce(': ' || nullif(trim(p_text), ''), '')
         else E'Answer to the AI''s questions:\n' || trim(p_text) end);
  -- the open requests of this dive, if any, are closed with it
  update ticket_ai_requests set status = case when p_skip then 'skipped' else 'answered' end,
    answer = nullif(trim(p_text), ''), answered_by = current_user_email(), answered_at = now(), note_id = v_note
  where dive_id = p_dive_id and status = 'open';
  insert into ticket_code_dive_events (dive_id, version, kind, actor_type, actor, role, body_md, data)
  values (p_dive_id, v_dive.version + 1, 'context', 'human', current_user_email(), 'architect',
          case when p_skip then 'Questions skipped' || coalesce(': ' || nullif(trim(p_text), ''), '')
               else p_text end,
          jsonb_build_object('info_answer', true, 'skip', p_skip, 'note_id', v_note));
  update ticket_code_dives set
    pending_action = case when p_skip then 'skip_info' else 'answer_info' end,
    action_payload = jsonb_build_object('text', p_text, 'skip', p_skip, 'by', current_user_email()),
    version = version + 1, updated_at = now()
  where id = p_dive_id;
end $$;
revoke all on function public.code_dive_answer_info(text, text, boolean) from public, anon;
grant execute on function public.code_dive_answer_info(text, text, boolean) to authenticated;
