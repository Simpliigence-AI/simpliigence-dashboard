-- 072 · Project Admin + Milestones (21 Dec 2026)
--
--  Admin tab      Each project names its PM and BA. Each of them connects their
--                 own Outlook mailbox and their own notetaker (Granola API key,
--                 or a Read AI webhook). Project mail is then read from their
--                 mailboxes and their meeting notes are attached to the project.
--  Milestones tab A checklist per project (kickoff, BRD, design, build, UAT,
--                 go-live, closure, case study). Sign-offs are detected in
--                 email, Slack, Teams and meeting notes and kept as evidence
--                 against the milestone, so the approval itself is visible.
--
--  Outlook needs no per-user Microsoft sign-in: the tenant app already holds
--  application Mail.Read. "Connect" is the person's own consent switch, and only
--  they can turn it on for their mailbox.

-- ── 1. Who is the PM / BA on a project ──────────────────────────────────
create table if not exists public.delivery_project_members (
  project_id text not null references public.delivery_projects(id) on delete cascade,
  email text not null check (email = lower(email)),
  role text not null check (role in ('pm', 'ba')),
  added_by text,
  created_at timestamptz not null default now(),
  primary key (project_id, email)
);
create index if not exists delivery_project_members_email on public.delivery_project_members (email);
alter table public.delivery_project_members enable row level security;
drop policy if exists "tab: project-plans" on public.delivery_project_members;
create policy "tab: project-plans" on public.delivery_project_members for all to authenticated
  using (has_tab('project-plans', 'view')) with check (has_tab('project-plans', 'edit'));
drop policy if exists "Partner scope" on public.delivery_project_members;
create policy "Partner scope" on public.delivery_project_members as restrictive for all to authenticated
  using ((not (select is_partner())) or partner_project_ok(project_id))
  with check ((not (select is_partner())) or partner_project_ok(project_id));
grant select, insert, update, delete on public.delivery_project_members to authenticated;

-- ── 2. Each person's connections (one row per person, used on every project) ──
create table if not exists public.delivery_user_connections (
  email text primary key check (email = lower(email)),
  outlook_enabled boolean not null default false,
  outlook_enabled_at timestamptz,
  outlook_last_read_at timestamptz,
  outlook_last_error text,
  notetaker_provider text check (notetaker_provider in ('granola', 'read_ai')),
  notetaker_status text not null default 'none' check (notetaker_status in ('none', 'connected', 'waiting', 'error')),
  notetaker_key_hint text,
  notetaker_connected_at timestamptz,
  notetaker_last_sync_at timestamptz,
  notetaker_last_note_at timestamptz,
  notetaker_last_error text,
  notetaker_stats jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.delivery_user_connections enable row level security;
drop policy if exists "read: project-plans or own" on public.delivery_user_connections;
create policy "read: project-plans or own" on public.delivery_user_connections for select to authenticated
  using ((has_tab('project-plans', 'view') and not (select is_partner())) or email = current_user_email());
grant select on public.delivery_user_connections to authenticated;

-- Read AI posts to a per-person webhook address; the token is the only credential.
create table if not exists public.delivery_notetaker_hooks (
  token_hash text primary key,
  email text not null unique,
  created_at timestamptz not null default now()
);
alter table public.delivery_notetaker_hooks enable row level security; -- service role only

-- Granola API keys live in Vault, never in a readable table.
create or replace function public.delivery_notetaker_secret_set(p_email text, p_secret text) returns void
language plpgsql security definer set search_path = public, vault, pg_temp as $$
declare v_name text := 'notetaker:' || lower(p_email); v_id uuid;
begin
  select id into v_id from vault.secrets where name = v_name;
  if v_id is null then perform vault.create_secret(p_secret, v_name, 'Delivery Cockpit notetaker API key');
  else perform vault.update_secret(v_id, p_secret); end if;
end $$;
create or replace function public.delivery_notetaker_secret_get(p_email text) returns text
language sql security definer set search_path = public, vault, pg_temp as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'notetaker:' || lower(p_email)
$$;
create or replace function public.delivery_notetaker_secret_clear(p_email text) returns void
language sql security definer set search_path = public, vault, pg_temp as $$
  delete from vault.secrets where name = 'notetaker:' || lower(p_email)
$$;
revoke all on function public.delivery_notetaker_secret_set(text, text) from public, anon, authenticated;
revoke all on function public.delivery_notetaker_secret_get(text) from public, anon, authenticated;
revoke all on function public.delivery_notetaker_secret_clear(text) from public, anon, authenticated;
grant execute on function public.delivery_notetaker_secret_set(text, text) to service_role;
grant execute on function public.delivery_notetaker_secret_get(text) to service_role;
grant execute on function public.delivery_notetaker_secret_clear(text) to service_role;

-- A person switches their own mailbox on or off. Nobody can do it for them.
create or replace function public.delivery_outlook_set(p_enabled boolean) returns public.delivery_user_connections
language plpgsql security definer set search_path = public, pg_temp as $$
declare me text := current_user_email(); r delivery_user_connections;
begin
  if me is null or not is_authorized_user() or (select is_partner()) then raise exception 'Not authorised'; end if;
  if me not like '%@simpliigence.com' then raise exception 'Only a Simpliigence mailbox can be connected'; end if;
  insert into delivery_user_connections (email, outlook_enabled, outlook_enabled_at, outlook_last_error)
  values (me, p_enabled, case when p_enabled then now() end, null)
  on conflict (email) do update set outlook_enabled = excluded.outlook_enabled,
    outlook_enabled_at = case when excluded.outlook_enabled then now() else delivery_user_connections.outlook_enabled_at end,
    outlook_last_error = null, updated_at = now()
  returning * into r;
  return r;
end $$;
revoke all on function public.delivery_outlook_set(boolean) from public, anon;
grant execute on function public.delivery_outlook_set(boolean) to authenticated;

-- ── 3. Meeting notes from a notetaker are project documents ─────────────
alter table public.delivery_documents drop constraint if exists delivery_documents_source_check;
alter table public.delivery_documents add constraint delivery_documents_source_check
  check (source in ('upload', 'generated', 'link', 'sharepoint', 'notetaker'));
alter table public.delivery_documents add column if not exists external_ref text;
create unique index if not exists delivery_documents_external_ref on public.delivery_documents (project_id, external_ref) where external_ref is not null;

alter table public.extracted_issues drop constraint if exists extracted_issues_source_check;
alter table public.extracted_issues add constraint extracted_issues_source_check
  check (source in ('email', 'teams', 'slack', 'status_report', 'ticket', 'meeting'));

-- ── 4. Slack / Teams messages handed over for sign-off detection ────────
-- Slack and Teams are read by the scheduled task through the connectors (the
-- Graph app has no Teams permission and there is no Slack bot token). It drops
-- project messages here; delivery-extract reads them once.
create table if not exists public.delivery_comm_inbox (
  id bigserial primary key,
  project_id text not null references public.delivery_projects(id) on delete cascade,
  source text not null check (source in ('slack', 'teams')),
  ref text not null,
  title text,
  from_name text,
  from_email text,
  sent_at timestamptz not null default now(),
  body text not null,
  url text,
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (source, ref)
);
create index if not exists delivery_comm_inbox_pending on public.delivery_comm_inbox (project_id) where processed_at is null;
alter table public.delivery_comm_inbox enable row level security; -- service role only

-- ── 5. Milestones and their sign-off evidence ───────────────────────────
create table if not exists public.delivery_milestones (
  id text primary key default substr(replace(gen_random_uuid()::text, '-', ''), 1, 16),
  project_id text not null references public.delivery_projects(id) on delete cascade,
  key text not null,
  name text not null,
  sort_order int not null default 100,
  needs_signoff boolean not null default true,
  status text not null default 'pending' check (status in ('pending', 'signed_off', 'done', 'not_applicable')),
  target_date date,
  signed_off_at timestamptz,
  signed_off_by text,
  evidence_id text,
  note text,
  updated_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, key)
);
create index if not exists delivery_milestones_project on public.delivery_milestones (project_id, sort_order);

create table if not exists public.delivery_milestone_evidence (
  id text primary key default substr(replace(gen_random_uuid()::text, '-', ''), 1, 16),
  project_id text not null references public.delivery_projects(id) on delete cascade,
  milestone_id text not null references public.delivery_milestones(id) on delete cascade,
  source text not null check (source in ('email', 'slack', 'teams', 'meeting', 'manual')),
  source_ref text not null,
  source_title text,
  source_from text,
  source_from_email text,
  source_at timestamptz,
  source_url text,
  quote text,
  excerpt text,
  signer text,
  confidence text not null default 'medium' check (confidence in ('high', 'medium', 'low')),
  state text not null default 'suggested' check (state in ('suggested', 'confirmed', 'rejected')),
  auto_confirmed boolean not null default false,
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (milestone_id, source, source_ref)
);
create index if not exists delivery_milestone_evidence_project on public.delivery_milestone_evidence (project_id, state);

do $$
declare t text;
begin
  foreach t in array array['delivery_milestones', 'delivery_milestone_evidence'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "tab: project-plans" on public.%I', t);
    execute format('drop policy if exists "Partner scope" on public.%I', t);
    execute format('create policy "Partner scope" on public.%I as restrictive for all to authenticated using ((not (select is_partner())) or partner_project_ok(project_id)) with check ((not (select is_partner())) or partner_project_ok(project_id))', t);
  end loop;
end $$;
create policy "tab: project-plans" on public.delivery_milestones for all to authenticated
  using (has_tab('project-plans', 'view')) with check (has_tab('project-plans', 'edit'));
grant select, insert, update, delete on public.delivery_milestones to authenticated;
-- Evidence is written only by the functions below, so a sign-off can't be typed straight into the table.
create policy "tab: project-plans" on public.delivery_milestone_evidence for select to authenticated
  using (has_tab('project-plans', 'view'));
grant select on public.delivery_milestone_evidence to authenticated;

-- The standard checklist, added the first time a project's Milestones tab is opened.
create or replace function public.delivery_milestones_ensure(p_project_id text) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare n int;
begin
  if auth.role() <> 'service_role' and not has_tab('project-plans', 'view') then raise exception 'Project Plans access needed'; end if;
  if not exists (select 1 from delivery_projects where id = p_project_id) then raise exception 'Project not found'; end if;
  if exists (select 1 from delivery_milestones where project_id = p_project_id) then return 0; end if;
  insert into delivery_milestones (project_id, key, name, sort_order, needs_signoff, updated_by)
  values
    (p_project_id, 'kickoff',         'Project kickoff held',                 10, false, 'system'),
    (p_project_id, 'brd_signoff',     'Requirements (BRD) sign-off',          20, true,  'system'),
    (p_project_id, 'design_signoff',  'Solution design sign-off',             30, true,  'system'),
    (p_project_id, 'build_complete',  'Build complete',                       40, false, 'system'),
    (p_project_id, 'uat_signoff',     'UAT sign-off',                         50, true,  'system'),
    (p_project_id, 'golive_approval', 'Go-live approval',                     60, true,  'system'),
    (p_project_id, 'closure_signoff', 'Project closure / final acceptance',   70, true,  'system'),
    (p_project_id, 'case_study',      'Marketing case study',                 80, false, 'system')
  on conflict (project_id, key) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.delivery_milestones_ensure(text) from public, anon;
grant execute on function public.delivery_milestones_ensure(text) to authenticated, service_role;

-- Point a milestone at its best remaining evidence (or back to pending).
create or replace function public.delivery_milestone_refresh(p_milestone_id text, p_actor text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare m delivery_milestones; e delivery_milestone_evidence;
begin
  select * into m from delivery_milestones where id = p_milestone_id for update;
  if not found then return; end if;
  select * into e from delivery_milestone_evidence
   where milestone_id = p_milestone_id and state = 'confirmed'
   order by source_at desc nulls last, created_at desc limit 1;
  if found then
    update delivery_milestones set status = case when m.needs_signoff then 'signed_off' else 'done' end,
      signed_off_at = coalesce(e.source_at, e.decided_at, now()), signed_off_by = coalesce(e.signer, e.source_from),
      evidence_id = e.id, updated_by = p_actor, updated_at = now()
    where id = p_milestone_id;
  elsif m.status in ('signed_off', 'done') then
    update delivery_milestones set status = 'pending', signed_off_at = null, signed_off_by = null, evidence_id = null,
      updated_by = p_actor, updated_at = now()
    where id = p_milestone_id;
  end if;
end $$;
revoke all on function public.delivery_milestone_refresh(text, text) from public, anon, authenticated;

-- The extractor records what it found. High-confidence approvals written by the client are confirmed on the spot.
create or replace function public.delivery_milestone_evidence_add(
  p_project_id text, p_key text, p_source text, p_ref text, p_title text, p_from text, p_from_email text,
  p_at timestamptz, p_url text, p_quote text, p_excerpt text, p_signer text, p_confidence text, p_auto boolean
) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare m delivery_milestones; v_id text;
begin
  perform delivery_milestones_ensure(p_project_id);
  select * into m from delivery_milestones where project_id = p_project_id and key = p_key;
  if not found or m.status = 'not_applicable' then return null; end if;
  insert into delivery_milestone_evidence (project_id, milestone_id, source, source_ref, source_title, source_from, source_from_email,
    source_at, source_url, quote, excerpt, signer, confidence, state, auto_confirmed, decided_by, decided_at)
  values (p_project_id, m.id, p_source, p_ref, left(p_title, 300), p_from, lower(p_from_email), p_at, p_url, left(p_quote, 600), left(p_excerpt, 1200),
    p_signer, p_confidence,
    case when p_auto and m.status = 'pending' then 'confirmed' else 'suggested' end,
    p_auto and m.status = 'pending',
    case when p_auto and m.status = 'pending' then 'auto' end,
    case when p_auto and m.status = 'pending' then now() end)
  on conflict (milestone_id, source, source_ref) do nothing
  returning id into v_id;
  if v_id is not null then perform delivery_milestone_refresh(m.id, 'auto'); end if;
  return v_id;
end $$;
revoke all on function public.delivery_milestone_evidence_add(text, text, text, text, text, text, text, timestamptz, text, text, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.delivery_milestone_evidence_add(text, text, text, text, text, text, text, timestamptz, text, text, text, text, text, boolean) to service_role;

-- A person confirms or rejects what was found.
create or replace function public.delivery_milestone_evidence_decide(p_evidence_id text, p_confirm boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare e delivery_milestone_evidence; who text := coalesce(current_user_email(), 'unknown');
begin
  if not has_tab('project-plans', 'edit') then raise exception 'Project Plans edit access needed'; end if;
  select * into e from delivery_milestone_evidence where id = p_evidence_id for update;
  if not found then raise exception 'Evidence not found'; end if;
  if (select is_partner()) and not partner_project_ok(e.project_id) then raise exception 'Not authorised'; end if;
  update delivery_milestone_evidence set state = case when p_confirm then 'confirmed' else 'rejected' end,
    decided_by = who, decided_at = now() where id = p_evidence_id;
  perform delivery_milestone_refresh(e.milestone_id, who);
end $$;
revoke all on function public.delivery_milestone_evidence_decide(text, boolean) from public, anon;
grant execute on function public.delivery_milestone_evidence_decide(text, boolean) to authenticated;

-- A person marks a milestone by hand: signed off / done (with where the approval is), pending, or not applicable.
create or replace function public.delivery_milestone_mark(
  p_milestone_id text, p_status text, p_signer text default null, p_at date default null, p_note text default null, p_url text default null
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare m delivery_milestones; who text := coalesce(current_user_email(), 'unknown');
begin
  if not has_tab('project-plans', 'edit') then raise exception 'Project Plans edit access needed'; end if;
  select * into m from delivery_milestones where id = p_milestone_id for update;
  if not found then raise exception 'Milestone not found'; end if;
  if (select is_partner()) and not partner_project_ok(m.project_id) then raise exception 'Not authorised'; end if;
  if p_status in ('signed_off', 'done') then
    if p_url is not null and trim(p_url) <> '' and p_url !~* '^https?://' then raise exception 'The link must start with https://'; end if;
    if m.needs_signoff and coalesce(trim(p_signer), '') = '' then raise exception 'Say who signed it off'; end if;
    insert into delivery_milestone_evidence (project_id, milestone_id, source, source_ref, source_title, source_from, source_at, source_url,
      quote, signer, confidence, state, decided_by, decided_at)
    values (m.project_id, m.id, 'manual', gen_random_uuid()::text, 'Recorded by ' || who, who, coalesce(p_at::timestamptz, now()), nullif(trim(p_url), ''),
      nullif(trim(p_note), ''), nullif(trim(p_signer), ''), 'high', 'confirmed', who, now());
    perform delivery_milestone_refresh(m.id, who);
  elsif p_status = 'pending' then
    update delivery_milestone_evidence set state = 'rejected', decided_by = who, decided_at = now()
     where milestone_id = m.id and state = 'confirmed';
    update delivery_milestones set status = 'pending', signed_off_at = null, signed_off_by = null, evidence_id = null,
      updated_by = who, updated_at = now() where id = m.id;
  elsif p_status = 'not_applicable' then
    update delivery_milestones set status = 'not_applicable', note = coalesce(nullif(trim(p_note), ''), note),
      signed_off_at = null, signed_off_by = null, evidence_id = null, updated_by = who, updated_at = now() where id = m.id;
  else
    raise exception 'Unknown status %', p_status;
  end if;
end $$;
revoke all on function public.delivery_milestone_mark(text, text, text, date, text, text) from public, anon;
grant execute on function public.delivery_milestone_mark(text, text, text, date, text, text) to authenticated;

-- ── 6. Hourly notetaker sync ────────────────────────────────────────────
do $$
begin
  perform cron.unschedule('delivery-notetaker-sync') where exists (select 1 from cron.job where jobname = 'delivery-notetaker-sync');
  perform cron.schedule('delivery-notetaker-sync', '25 * * * *', $cron$
    SELECT net.http_post(
      url := 'https://mhmxlubithnidopmkwgt.supabase.co/functions/v1/delivery-notetaker',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'SUPABASE_ANON_KEY'),
        'X-Cron-Secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'DELIVERY_CRON_SECRET')),
      body := '{"action":"sync"}'::jsonb,
      timeout_milliseconds := 150000);
  $cron$);
end $$;
