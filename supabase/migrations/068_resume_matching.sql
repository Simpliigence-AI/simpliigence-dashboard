-- 068: resume matching on requisitions (Raghu, 16 Dec 2026).
-- "Find matching resumes" on every India and Global (US) requisition ranks the
-- whole candidate database against the JD, location and budget.
--
-- 1. Global requisitions get the same billing fields India already has, so
--    matching can use location and budget there too. All optional.
alter table public.us_staffing_requisitions
  add column if not exists location text,
  add column if not exists work_mode text,
  add column if not exists budget_per_hour_usd numeric;

-- 2. A shortlist per requisition. Shortlisting never moves a candidate off the
--    role they are on: it records "consider this person for that role", for
--    India and US requisitions alike.
create table if not exists public.requisition_shortlist (
  id uuid primary key default gen_random_uuid(),
  req_scope text not null check (req_scope in ('india', 'us')),
  requisition_id text not null,
  candidate_id text not null,
  match_score int,
  note text,
  added_by text,
  created_at timestamptz not null default now(),
  unique (req_scope, requisition_id, candidate_id)
);
create index if not exists requisition_shortlist_req_idx on public.requisition_shortlist (req_scope, requisition_id);

alter table public.requisition_shortlist enable row level security;
revoke all on public.requisition_shortlist from anon;
grant select, insert, update, delete on public.requisition_shortlist to authenticated;

drop policy if exists "Staff manage shortlist" on public.requisition_shortlist;
create policy "Staff manage shortlist" on public.requisition_shortlist for all to authenticated
  using (is_authorized_user() and not (select public.is_partner()))
  with check (is_authorized_user() and not (select public.is_partner()));
