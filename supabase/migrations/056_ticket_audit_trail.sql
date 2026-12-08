-- Audit trail for a Concierge ticket: everything done on it, by whom, and whether a person, an
-- AI agent or the system (email sync, automation) did it.
--
-- 1. Changes to the ticket's fields (status, assignee, priority, resolution, ...) and to its hours
--    and attachments are now kept in audit_log with old and new values and the signed-in person
--    who made them. A change with no signed-in person was made by the system.
-- 2. ticket_audit_trail(ticket) merges those changes with the records each part of the ticket
--    already keeps (messages, notes, hours, attachments, AI analyses, the code deep dive's own
--    history) into one list, newest first. AI work is shown as the agent (skill and model) with
--    the person who asked for it.

-- Tickets: only the fields people decide (sync stamps and counters change constantly and are
-- left out, so the log stays small).
create or replace function public.audit_ticket_fields()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  watched text[] := array['status', 'priority', 'assignee_email', 'resolution', 'due_date',
                          'estimated_hours', 'billing_month', 'account', 'account_id', 'subject'];
  changed text[];
  uid uuid := auth.uid();
begin
  begin
    select array_agg(f) into changed from unnest(watched) f
     where to_jsonb(new) -> f is distinct from to_jsonb(old) -> f;
    if changed is null then return new; end if;
    insert into audit_log (user_id, user_email, table_name, op, record_id, old_data, new_data, changed_fields)
    values (uid, (select email from auth.users where id = uid), 'tickets', 'UPDATE', new.id,
            (select jsonb_object_agg(f, to_jsonb(old) -> f) from unnest(changed) f),
            (select jsonb_object_agg(f, to_jsonb(new) -> f) from unnest(changed) f), changed);
  exception when others then
    raise warning 'audit_ticket_fields failed: % / %', sqlstate, sqlerrm;
  end;
  return new;
end $$;

drop trigger if exists trg_audit_ticket_fields on public.tickets;
create trigger trg_audit_ticket_fields after update on public.tickets
  for each row execute function audit_ticket_fields();

-- Hours and attachments: every change, including deletions, through the generic audit.
drop trigger if exists trg_audit_ticket_time_entries on public.ticket_time_entries;
create trigger trg_audit_ticket_time_entries after insert or update or delete on public.ticket_time_entries
  for each row execute function record_audit();
drop trigger if exists trg_audit_ticket_attachments on public.ticket_attachments;
create trigger trg_audit_ticket_attachments after insert or update or delete on public.ticket_attachments
  for each row execute function record_audit();

create index if not exists audit_log_table_record_idx on public.audit_log (table_name, record_id);

create or replace function public.ticket_audit_trail(p_ticket_id text)
returns table (
  at timestamptz,
  actor_type text,     -- 'person' | 'agent' | 'system' | 'client'
  actor text,          -- email, agent name, or what the system is
  on_behalf_of text,   -- for agent work: the person who asked for it
  area text,           -- Ticket, Email, Note, Hours, Attachment, Incident analysis, ...
  action text,
  detail text
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with me as (select is_authorized_user() as ok)
  select * from (
    -- The ticket arriving
    select t.created_at, case when t.source ilike '%email%' or t.sender_email is not null then 'client' else 'system' end,
           coalesce(t.sender_email, t.source, 'system'), null::text, 'Ticket', 'Ticket created',
           concat_ws(' · ', 'via ' || t.source, t.subject)
      from tickets t where t.id = p_ticket_id

    union all
    -- Field changes on the ticket (status, assignee, priority, resolution, ...)
    select a.ts, case when a.user_email is null then 'system' else 'person' end,
           coalesce(a.user_email, 'system (sync or automation)'), null, 'Ticket',
           case a.op when 'UPDATE' then 'Changed ' || array_to_string(a.changed_fields, ', ')
                     when 'DELETE' then 'Deleted' else 'Created' end,
           (select string_agg(format('%s: %s → %s', f,
                     coalesce(left(a.old_data ->> f, 80), '—'), coalesce(left(a.new_data ->> f, 80), '—')), '; ')
              from unnest(a.changed_fields) f)
      from audit_log a
     where a.table_name = 'tickets' and a.record_id = p_ticket_id and a.op = 'UPDATE'

    union all
    -- Hours or attachments removed
    select a.ts, case when a.user_email is null then 'system' else 'person' end,
           coalesce(a.user_email, 'system'), null,
           case a.table_name when 'ticket_time_entries' then 'Hours' else 'Attachment' end,
           case a.table_name when 'ticket_time_entries' then 'Removed ' || (a.old_data ->> 'hours') || 'h'
                else 'Removed file' end,
           coalesce(a.old_data ->> 'file_name', left(a.old_data ->> 'notes', 160))
      from audit_log a
     where a.table_name in ('ticket_time_entries', 'ticket_attachments') and a.op = 'DELETE'
       and a.old_data ->> 'ticket_id' = p_ticket_id

    union all
    -- Mail and notes
    select m.received_at,
           case m.direction when 'inbound' then 'client' when 'system' then 'system'
                else case when m.created_by is null then 'system' else 'person' end end,
           case when m.direction = 'system' then 'system'
                else coalesce(case when m.direction = 'inbound' then m.from_email end, m.created_by, m.from_email, 'system') end,
           null,
           case m.direction when 'internal_note' then 'Note' when 'system' then 'Ticket' else 'Email' end,
           case m.direction when 'inbound' then 'Email received' when 'outbound' then 'Email sent'
                when 'internal_note' then 'Internal note added' else 'System message' end,
           left(coalesce(m.subject, m.body_text, ''), 160)
      from ticket_messages m where m.ticket_id = p_ticket_id

    union all
    select e.created_at, 'person', e.user_email, null, 'Hours',
           'Logged ' || e.hours || 'h', left(e.notes, 160)
      from ticket_time_entries e where e.ticket_id = p_ticket_id

    union all
    select x.created_at, case when x.created_by is null then 'system' else 'person' end,
           coalesce(x.created_by, 'email sync'), null, 'Attachment', 'File attached', x.file_name
      from ticket_attachments x where x.ticket_id = p_ticket_id and not x.is_inline

    union all
    -- AI work: the agent did it, at the request of a person
    select i.created_at, 'agent', coalesce(i.skill_name, 'adlc-incident') || ' · ' || coalesce(i.model, 'model'),
           i.created_by, 'Incident analysis', 'Diagnosis written', null
      from ticket_incident_analyses i where i.ticket_id = p_ticket_id
    union all
    select i.accepted_at, 'person', i.accepted_by, null, 'Incident analysis', 'Diagnosis accepted', null
      from ticket_incident_analyses i where i.ticket_id = p_ticket_id and i.accepted_at is not null

    union all
    select o.created_at, 'agent', 'org deep dive · ' || coalesce(o.model, 'model'), o.created_by,
           'Org deep dive', 'Analysis of the Salesforce org ' || o.status,
           concat_ws(' · ', o.org_name, o.sf_username, left(o.error, 120))
      from ticket_org_analyses o where o.ticket_id = p_ticket_id

    union all
    select f.created_at, 'agent', coalesce(f.skill_name, 'adlc-incident-review') || ' · ' || coalesce(f.model, 'model'),
           f.created_by, 'Fix review', 'Fix reviewed (revision ' || f.revision || ')',
           case when f.blocking then 'Blocking findings' else 'No blocking findings' end
      from ticket_fix_reviews f where f.ticket_id = p_ticket_id

    union all
    -- The code deep dive keeps its own history with AI / person / system already marked
    select ev.created_at,
           case ev.actor_type when 'ai' then 'agent' when 'human' then 'person' else 'system' end,
           coalesce(ev.actor, case ev.actor_type when 'ai' then 'ADLC engine' else 'ADLC worker' end),
           case when ev.actor_type = 'ai' then d.created_by end,
           'Deep dive from code',
           (case ev.kind when 'report' then 'Email sent' when 'code_check' then 'Code compared'
                 when 'readiness' then 'Readiness checked' when 'context' then 'Context or owners changed'
                 when 'gate' then case when ev.actor_type = 'human' then 'Gate decision' else 'Decision recorded by the engine' end
                 when 'scope' then 'Scope set' when 'impact' then 'Impact analysed'
                 when 'investigation' then 'Code investigated' when 'design' then 'Fix approach designed'
                 when 'error' then 'Step failed' else initcap(replace(ev.kind, '_', ' ')) end)
           || case ev.role when 'ba' then ' (BA)' when 'architect' then ' (architect / tech lead)'
                           when 'developer' then ' (developer)' else '' end,
           left(split_part(coalesce(ev.body_md, ''), E'\n', 1), 200)
      from ticket_code_dive_events ev join ticket_code_dives d on d.id = ev.dive_id
     where d.ticket_id = p_ticket_id
  ) rows(at, actor_type, actor, on_behalf_of, area, action, detail)
  where (select ok from me) and at is not null
  order by at desc;
$$;

revoke all on function public.ticket_audit_trail(text) from public, anon;
grant execute on function public.ticket_audit_trail(text) to authenticated;
