-- 051_user_stories.sql
-- User Stories tab on a project plan.
--
-- A story set is one AI-generated version of a project's user stories, built
-- from the project's documents (SOW, requirements, transcripts, designs) plus
-- any extra context the PM adds. Exactly one set per project is 'current';
-- generating or restoring a version archives the one before it.
-- Each story links to a heatmap feature (delivery_features) and to the SOW
-- scope item it covers, and can carry an on-demand solution design.

create table if not exists public.delivery_story_sets (
  id text primary key default substr(replace(gen_random_uuid()::text, '-', ''), 1, 16),
  project_id text not null references public.delivery_projects(id) on delete cascade,
  version int not null,
  state text not null default 'current' check (state in ('current', 'archived')),
  context text,                       -- refinement notes the PM typed for this version
  review jsonb not null default '{}', -- document review: summary, gaps, conflicts, open questions, uncovered scope
  sources jsonb not null default '[]',-- [{id, name, chars, truncated}] documents read
  parent_set_id text references public.delivery_story_sets(id) on delete set null,
  created_by text,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  unique (project_id, version)
);
create unique index if not exists delivery_story_sets_one_current
  on public.delivery_story_sets(project_id) where state = 'current';

create table if not exists public.delivery_user_stories (
  id text primary key default substr(replace(gen_random_uuid()::text, '-', ''), 1, 16),
  set_id text not null references public.delivery_story_sets(id) on delete cascade,
  project_id text not null references public.delivery_projects(id) on delete cascade,
  story_key text not null,            -- US-001
  epic text,
  title text not null,
  role text,
  want text,
  so_that text,
  description text,
  acceptance_criteria jsonb not null default '[]',
  priority text check (priority in ('must', 'should', 'could', 'wont')),
  story_points int,
  sf_notes text,
  dependencies text,
  sources jsonb not null default '[]',
  sow_ref text,                       -- the in-scope requirement it covers
  feature_id text references public.delivery_features(id) on delete set null,
  status text not null default 'draft' check (status in ('draft', 'ready', 'in_progress', 'done')),
  order_index int not null default 0,
  solution_design text,
  design_at timestamptz,
  design_by text,
  created_at timestamptz not null default now()
);
create index if not exists delivery_user_stories_set on public.delivery_user_stories(set_id, order_index);
create index if not exists delivery_user_stories_feature on public.delivery_user_stories(feature_id);

alter table public.delivery_story_sets enable row level security;
alter table public.delivery_user_stories enable row level security;

drop policy if exists "tab: project-plans" on public.delivery_story_sets;
create policy "tab: project-plans" on public.delivery_story_sets for all to authenticated
  using (has_tab('project-plans', 'view')) with check (has_tab('project-plans', 'edit'));
drop policy if exists "tab: project-plans" on public.delivery_user_stories;
create policy "tab: project-plans" on public.delivery_user_stories for all to authenticated
  using (has_tab('project-plans', 'view')) with check (has_tab('project-plans', 'edit'));

revoke all on public.delivery_story_sets, public.delivery_user_stories from anon;
grant select, insert, update, delete on public.delivery_story_sets, public.delivery_user_stories to authenticated;

-- Save a new version atomically: archive the current set, insert the new one
-- and its stories. Solution designs carry over for stories the model marked
-- unchanged (same story_key).
create or replace function public.delivery_save_story_set(
  p_project_id text, p_context text, p_review jsonb, p_sources jsonb, p_stories jsonb, p_actor text
) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_prev text; v_ver int; v_id text;
begin
  if not has_tab('project-plans', 'edit') then raise exception 'Project Plans edit access needed'; end if;
  select id into v_prev from delivery_story_sets where project_id = p_project_id and state = 'current';
  select coalesce(max(version), 0) + 1 into v_ver from delivery_story_sets where project_id = p_project_id;
  update delivery_story_sets set state = 'archived', archived_at = now() where id = v_prev;
  insert into delivery_story_sets (project_id, version, context, review, sources, parent_set_id, created_by)
    values (p_project_id, v_ver, nullif(trim(coalesce(p_context, '')), ''), coalesce(p_review, '{}'), coalesce(p_sources, '[]'), v_prev, p_actor)
    returning id into v_id;
  insert into delivery_user_stories (set_id, project_id, story_key, epic, title, role, want, so_that, description,
    acceptance_criteria, priority, story_points, sf_notes, dependencies, sources, sow_ref, feature_id, order_index,
    solution_design, design_at, design_by)
  select v_id, p_project_id, s->>'story_key', s->>'epic', s->>'title', s->>'role', s->>'want', s->>'so_that', s->>'description',
    coalesce(s->'acceptance_criteria', '[]'),
    case when s->>'priority' in ('must','should','could','wont') then s->>'priority' end,
    nullif(s->>'story_points', '')::int, s->>'sf_notes', s->>'dependencies', coalesce(s->'sources', '[]'), s->>'sow_ref',
    (select f.id from delivery_features f where f.id = s->>'feature_id' and f.project_id = p_project_id),
    ord::int,
    o.solution_design, o.design_at, o.design_by
  from jsonb_array_elements(p_stories) with ordinality as t(s, ord)
  left join delivery_user_stories o
    on v_prev is not null and o.set_id = v_prev and o.story_key = s->>'story_key' and coalesce((s->>'unchanged')::boolean, false);
  return v_id;
end $$;
revoke all on function public.delivery_save_story_set(text, text, jsonb, jsonb, jsonb, text) from public, anon;
grant execute on function public.delivery_save_story_set(text, text, jsonb, jsonb, jsonb, text) to authenticated;

-- Make an archived version current again (the current one is archived).
create or replace function public.delivery_restore_story_set(p_set_id text) returns void
language plpgsql security definer set search_path = public as $$
declare v_project text;
begin
  if not has_tab('project-plans', 'edit') then raise exception 'Project Plans edit access needed'; end if;
  select project_id into v_project from delivery_story_sets where id = p_set_id;
  if v_project is null then raise exception 'Version not found'; end if;
  update delivery_story_sets set state = 'archived', archived_at = now() where project_id = v_project and state = 'current' and id <> p_set_id;
  update delivery_story_sets set state = 'current', archived_at = null where id = p_set_id;
end $$;
revoke all on function public.delivery_restore_story_set(text) from public, anon;
grant execute on function public.delivery_restore_story_set(text) to authenticated;
