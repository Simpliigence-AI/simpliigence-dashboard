-- 052_delivery_ai_jobs.sql
-- Background AI jobs for Project Plans (delivery-ai job-start). Long AI steps (user story
-- review/outline/writing, solution designs) run past the 150 s edge request limit, so the
-- function answers with a job id at once and the browser polls this row for the result.
create table if not exists public.delivery_ai_jobs (
  id text primary key default substr(replace(gen_random_uuid()::text, '-', ''), 1, 16),
  project_id text references public.delivery_projects(id) on delete cascade,
  action text not null,
  status text not null default 'running' check (status in ('running', 'done', 'error')),
  result jsonb,
  error text,
  created_by text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists delivery_ai_jobs_project on public.delivery_ai_jobs(project_id, created_at desc);
alter table public.delivery_ai_jobs enable row level security;
drop policy if exists "tab: project-plans" on public.delivery_ai_jobs;
create policy "tab: project-plans" on public.delivery_ai_jobs for all to authenticated
  using (has_tab('project-plans', 'view')) with check (has_tab('project-plans', 'edit'));
revoke all on public.delivery_ai_jobs from anon;
grant select, insert, update on public.delivery_ai_jobs to authenticated;
