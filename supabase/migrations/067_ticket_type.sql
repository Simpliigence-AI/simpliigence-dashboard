-- 067: ticket type (Thomas Prévost, 13 Dec 2026 via Raghu): the partner's
-- "Tickets" tab shows a "Type de ticket" column — Incident, Changement, Bug.
alter table public.tickets add column if not exists ticket_type text
  check (ticket_type is null or ticket_type in ('incident', 'change', 'bug'));
