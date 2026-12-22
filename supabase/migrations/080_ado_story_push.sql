-- User Stories → Azure DevOps (one-way push) and the ADO status shown back on each story.
--
-- Builds on the ADO link that has been live since 26 Sep 2026 (delivery_projects.ado_team /
-- ado_area_path, table ado_work_items, RPC delivery_set_ado_link, cron ado-sync).
-- Content goes Cockpit → ADO only. State, sprint and assignee are read back from ADO.
-- The ado_* columns on a story are written by the ado-sync edge function (service role) and
-- by the two version functions below, never by a browser session.

alter table public.delivery_user_stories
  add column if not exists ado_id integer,
  add column if not exists ado_url text,
  add column if not exists ado_state text,
  add column if not exists ado_sprint text,
  add column if not exists ado_assigned_to text,
  add column if not exists ado_pushed_at timestamptz,
  add column if not exists ado_pushed_by text,
  add column if not exists ado_push_error text,
  add column if not exists ado_push_started_at timestamptz,
  add column if not exists ado_checked_at timestamptz;

alter table public.delivery_user_stories drop constraint if exists delivery_user_stories_status_check;
alter table public.delivery_user_stories add constraint delivery_user_stories_status_check
  check (status in ('draft', 'ready', 'pushed', 'in_progress', 'done'));

create index if not exists delivery_user_stories_ado_id_idx on public.delivery_user_stories (ado_id) where ado_id is not null;

-- A signed-in user can edit a story but not point it at another ADO item.
create or replace function public.delivery_story_ado_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if current_user not in ('authenticated', 'anon') then return new; end if;
  if tg_op = 'INSERT' then
    new.ado_id := null; new.ado_url := null; new.ado_state := null; new.ado_sprint := null; new.ado_assigned_to := null;
    new.ado_pushed_at := null; new.ado_pushed_by := null; new.ado_push_error := null; new.ado_push_started_at := null; new.ado_checked_at := null;
  else
    new.ado_id := old.ado_id; new.ado_url := old.ado_url; new.ado_state := old.ado_state; new.ado_sprint := old.ado_sprint; new.ado_assigned_to := old.ado_assigned_to;
    new.ado_pushed_at := old.ado_pushed_at; new.ado_pushed_by := old.ado_pushed_by; new.ado_push_error := old.ado_push_error; new.ado_push_started_at := old.ado_push_started_at; new.ado_checked_at := old.ado_checked_at;
  end if;
  if new.status = 'pushed' and new.ado_id is null then raise exception 'Use Push to ADO to mark a story as pushed.'; end if;
  return new;
end $$;
drop trigger if exists delivery_story_ado_guard on public.delivery_user_stories;
create trigger delivery_story_ado_guard before insert or update on public.delivery_user_stories
  for each row execute function public.delivery_story_ado_guard();

-- New version: a story that continues (same key on a refine, or the same title) keeps its ADO
-- item, so pushing it again updates that item instead of creating a second one. An unchanged
-- pushed story also keeps its status; a changed one goes back to Draft.
create or replace function public.delivery_save_story_set(p_project_id text, p_context text, p_review jsonb, p_sources jsonb, p_stories jsonb, p_actor text)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_prev text; v_ver int; v_id text;
begin
  perform public.partner_guard(public.partner_project_ok(p_project_id));
  if not has_tab('project-plans', 'edit') then raise exception 'Project Plans edit access needed'; end if;
  select id into v_prev from delivery_story_sets where project_id = p_project_id and state = 'current';
  select coalesce(max(version), 0) + 1 into v_ver from delivery_story_sets where project_id = p_project_id;
  update delivery_story_sets set state = 'archived', archived_at = now() where id = v_prev;
  insert into delivery_story_sets (project_id, version, context, review, sources, parent_set_id, created_by)
    values (p_project_id, v_ver, nullif(trim(coalesce(p_context, '')), ''), coalesce(p_review, '{}'), coalesce(p_sources, '[]'), v_prev, p_actor)
    returning id into v_id;
  insert into delivery_user_stories (set_id, project_id, story_key, epic, title, role, want, so_that, description,
    acceptance_criteria, priority, story_points, sf_notes, dependencies, sources, sow_ref, feature_id, order_index,
    solution_design, design_at, design_by,
    status, ado_id, ado_url, ado_state, ado_sprint, ado_assigned_to, ado_pushed_at, ado_pushed_by, ado_checked_at)
  select v_id, p_project_id, s->>'story_key', s->>'epic', s->>'title', s->>'role', s->>'want', s->>'so_that', s->>'description',
    coalesce(s->'acceptance_criteria', '[]'),
    case when s->>'priority' in ('must','should','could','wont') then s->>'priority' end,
    nullif(s->>'story_points', '')::int, s->>'sf_notes', s->>'dependencies', coalesce(s->'sources', '[]'), s->>'sow_ref',
    (select f.id from delivery_features f where f.id = s->>'feature_id' and f.project_id = p_project_id),
    ord::int,
    o.solution_design, o.design_at, o.design_by,
    case when o.ado_id is not null then o.status else 'draft' end,
    a.ado_id, a.ado_url, a.ado_state, a.ado_sprint, a.ado_assigned_to, a.ado_pushed_at, a.ado_pushed_by, a.ado_checked_at
  from jsonb_array_elements(p_stories) with ordinality as t(s, ord)
  left join delivery_user_stories o
    on v_prev is not null and o.set_id = v_prev and o.story_key = s->>'story_key' and coalesce((s->>'unchanged')::boolean, false)
  left join lateral (
    select x.* from delivery_user_stories x
     where v_prev is not null and x.set_id = v_prev and x.ado_id is not null
       and ((coalesce(p_review->>'mode', '') = 'refine' and x.story_key = s->>'story_key')
         or (coalesce(p_review->>'mode', '') <> 'refine' and lower(trim(x.title)) = lower(trim(s->>'title'))))
     order by x.order_index limit 1) a on true;
  return v_id;
end $$;

-- Restoring a version: stories first pushed from the version being replaced keep their ADO item.
create or replace function public.delivery_restore_story_set(p_set_id text) returns void
language plpgsql security definer set search_path = public as $$
declare v_project text; v_cur text;
begin
  perform public.partner_guard(exists (select 1 from public.delivery_story_sets s where s.id = p_set_id and public.partner_project_ok(s.project_id)));
  if not has_tab('project-plans', 'edit') then raise exception 'Project Plans edit access needed'; end if;
  select project_id into v_project from delivery_story_sets where id = p_set_id;
  if v_project is null then raise exception 'Version not found'; end if;
  select id into v_cur from delivery_story_sets where project_id = v_project and state = 'current' and id <> p_set_id;
  update delivery_user_stories t
     set ado_id = c.ado_id, ado_url = c.ado_url, ado_state = c.ado_state, ado_sprint = c.ado_sprint, ado_assigned_to = c.ado_assigned_to,
         ado_pushed_at = c.ado_pushed_at, ado_pushed_by = c.ado_pushed_by, ado_checked_at = c.ado_checked_at
    from delivery_user_stories c
   where t.set_id = p_set_id and t.ado_id is null and c.set_id = v_cur and c.ado_id is not null
     and c.story_key = t.story_key and lower(trim(c.title)) = lower(trim(t.title));
  update delivery_story_sets set state = 'archived', archived_at = now() where project_id = v_project and state = 'current' and id <> p_set_id;
  update delivery_story_sets set state = 'current', archived_at = null where id = p_set_id;
end $$;
