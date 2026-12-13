-- 066: Raghu (13 Dec, after the call with Thomas) — the FDF partner view
-- replaces the resume database with a "Team" page: the people named in the
-- FDF proposal, their CVs (summarised, French) and availability.
-- People data lives here behind RLS, never in the public repo.

create table if not exists public.fdf_team_members (
  id text primary key,
  sort_order int not null default 100,
  full_name text not null,
  initials text not null default '',
  role_fr text not null default '',
  group_fr text not null default '',          -- 'Pilotage', 'Équipe terrain (Paris)', 'Développement (Bangalore)'
  location_fr text not null default '',
  availability_fr text not null default '',
  availability_status text not null default 'confirm' check (availability_status in ('available','planned','confirm')),
  summary_fr text not null default '',
  cv jsonb not null default '{}'::jsonb,       -- {experiences:[{periode,poste,client,points[]}], competences[], certifications[], formation[], langues[]}
  updated_at timestamptz not null default now(),
  updated_by text
);
alter table public.fdf_team_members enable row level security;
revoke all on public.fdf_team_members from anon;
grant select, update on public.fdf_team_members to authenticated;

drop policy if exists "Authorized users read" on public.fdf_team_members;
create policy "Authorized users read" on public.fdf_team_members for select to authenticated
  using (is_authorized_user());
-- Staff (never the partner) may edit availability and CV text.
drop policy if exists "Staff edit" on public.fdf_team_members;
create policy "Staff edit" on public.fdf_team_members for update to authenticated
  using (is_authorized_user() and not (select public.is_partner()))
  with check (is_authorized_user() and not (select public.is_partner()));

-- The partner no longer gets the resume database.
revoke select on public.partner_candidates from authenticated;
