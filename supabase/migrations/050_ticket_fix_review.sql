-- 050 · Review fix on Concierge tickets (2 Dec 2026)
--
-- 1. An incident diagnosis can be accepted by a person. Only an accepted
--    diagnosis is passed to the fix review as the "approved design".
-- 2. "Review fix" runs the adlc-incident-review skill (edge function
--    concierge-fix-review) on the fix attached to the ticket, in a separate
--    context from whoever wrote it. Every run is kept.

alter table public.ticket_incident_analyses
  add column if not exists accepted_by text,
  add column if not exists accepted_at timestamptz;
grant update (accepted_by, accepted_at) on public.ticket_incident_analyses to authenticated;

create table if not exists public.ticket_fix_reviews (
  id text primary key default gen_random_uuid()::text,
  ticket_id text not null references public.tickets(id) on delete cascade,
  analysis_id text references public.ticket_incident_analyses(id) on delete set null,
  review_md text not null,
  blocking boolean,                              -- parsed from "Bloquant : oui/non" / "Blocking: yes/no"
  revision text,                                 -- commit, PR or file set the engineer named
  skill_name text not null default 'adlc-incident-review',
  model text,
  inputs jsonb not null default '{}'::jsonb,
  usage jsonb,
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists ticket_fix_reviews_ticket_idx
  on public.ticket_fix_reviews (ticket_id, created_at desc);

alter table public.ticket_fix_reviews enable row level security;
drop policy if exists "Authorized users only" on public.ticket_fix_reviews;
create policy "Authorized users only" on public.ticket_fix_reviews for all to authenticated
  using (is_authorized_user()) with check (is_authorized_user());
grant select, insert, delete on public.ticket_fix_reviews to authenticated;
