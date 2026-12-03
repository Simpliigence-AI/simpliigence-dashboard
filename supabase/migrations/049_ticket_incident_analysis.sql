-- 049 · ADLC Incident analysis on Concierge tickets (2 Dec 2026)
--
-- "Analyze incident" on a ticket runs the ADLC Incident skill (edge function
-- concierge-incident-analysis) over the ticket, its email thread, internal
-- notes and attachments (screenshots, LWC/Apex extracts, data model). Every
-- run is kept, newest first, so a re-run after new information never loses
-- the earlier diagnosis.

create table if not exists public.ticket_incident_analyses (
  id text primary key default gen_random_uuid()::text,
  ticket_id text not null references public.tickets(id) on delete cascade,
  analysis_md text not null,
  skill_name text not null default 'adlc-incident',
  model text,
  inputs jsonb not null default '{}'::jsonb,   -- what the run read: messages, files used / skipped
  usage jsonb,
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists ticket_incident_analyses_ticket_idx
  on public.ticket_incident_analyses (ticket_id, created_at desc);

alter table public.ticket_incident_analyses enable row level security;
drop policy if exists "Authorized users only" on public.ticket_incident_analyses;
create policy "Authorized users only" on public.ticket_incident_analyses for all to authenticated
  using (is_authorized_user()) with check (is_authorized_user());
grant select, insert, delete on public.ticket_incident_analyses to authenticated;
