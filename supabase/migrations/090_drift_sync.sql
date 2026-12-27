-- 090_drift_sync.sql  (needs 073, 061, 065)
-- Selective drift sync: compare an account's production repo with its sandbox repo,
-- list every difference with a comment, and let a named person pick which production versions are
-- deployed to the sandbox. Production is only read, never written.
--   concierge_drift_syncers  who may start a sync (kept by admins and managers)
--   concierge_drift_scans    one comparison of the two repos
--   concierge_drift_items    one row per component that differs, with its comment
--   concierge_drift_syncs    one sync (or undo): what was picked, by whom, and how it ended
-- The ADLC worker claims queued scans and syncs with drift_claim() and does the work.

create table if not exists public.concierge_drift_syncers (
  email    text primary key check (email = lower(trim(email)) and email like '%_@_%'),
  added_by text default public.current_user_email(),
  added_at timestamptz not null default now()
);

create table if not exists public.concierge_drift_scans (
  id             uuid primary key default gen_random_uuid(),
  account_key    text not null,                 -- lower(trim(account name))
  account_name   text not null,
  status         text not null default 'queued' check (status in ('queued', 'running', 'ready', 'error')),
  progress       text,
  error          text,
  prod_repo_url  text not null,
  prod_repo_branch text,
  sandbox_repo_url text not null,
  sandbox_repo_branch text,
  prod_commit    text,
  prod_read_at   timestamptz,                   -- when that commit (the backup) was made
  sandbox_commit text,
  sandbox_read_at timestamptz,
  item_count     int,
  requested_by   text not null,
  created_at     timestamptz not null default now(),
  finished_at    timestamptz
);
create index if not exists concierge_drift_scans_account on public.concierge_drift_scans (account_key, created_at desc);

create table if not exists public.concierge_drift_items (
  scan_id    uuid not null references public.concierge_drift_scans(id) on delete cascade,
  key        text not null,                     -- the component, e.g. classes/Foo.cls or labels/My_Label
  grp        text not null,
  type       text not null,
  name       text not null,
  state      text not null check (state in ('differs', 'prod_only', 'sandbox_only')),
  selectable boolean not null,
  no_effect  boolean not null default false,    -- the files differ but the metadata means the same
  risk       text,
  comment    text not null,
  comment_by text not null default 'rule' check (comment_by in ('rule', 'ai')),
  open_work  text,                              -- open fix pull requests that touch it
  diff       text,
  files      text[] not null default '{}',
  hash       text not null,                     -- of both versions: a sync stops if they moved on
  primary key (scan_id, key)
);
create index if not exists concierge_drift_items_hash on public.concierge_drift_items (hash) where comment_by = 'ai';

create table if not exists public.concierge_drift_syncs (
  id           uuid primary key default gen_random_uuid(),
  scan_id      uuid not null references public.concierge_drift_scans(id),
  account_key  text not null,
  ticket_id    text,
  undo_of      uuid references public.concierge_drift_syncs(id),
  keys         text[] not null check (cardinality(keys) > 0),
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'stopped', 'failed')),
  progress     text,
  report       text,                            -- what happened, or why nothing was changed
  not_undone   text[] not null default '{}',    -- undo: components that were new, to remove by hand
  base_commit  text,                            -- the sandbox repo before the sync: undo reads it
  sync_commit  text,
  pr_url       text,
  requested_by text not null,
  created_at   timestamptz not null default now(),
  finished_at  timestamptz
);
create index if not exists concierge_drift_syncs_account on public.concierge_drift_syncs (account_key, created_at desc);
-- One sync at a time for an account.
create unique index if not exists concierge_drift_syncs_one_open on public.concierge_drift_syncs (account_key)
  where status in ('queued', 'running');
create unique index if not exists concierge_drift_scans_one_open on public.concierge_drift_scans (account_key)
  where status in ('queued', 'running');

-- Reading: authorized Cockpit users, never partners. Writing scans and syncs: only through the functions.
do $$
declare t text;
begin
  foreach t in array array['concierge_drift_syncers', 'concierge_drift_scans', 'concierge_drift_items', 'concierge_drift_syncs'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
    execute format('drop policy if exists "Authorized users read" on public.%I', t);
    execute format('create policy "Authorized users read" on public.%I for select to authenticated using (is_authorized_user())', t);
    execute format('drop policy if exists "Partner scope" on public.%I', t);
    execute format('create policy "Partner scope" on public.%I as restrictive for all to authenticated
                    using (not (select public.is_partner())) with check (not (select public.is_partner()))', t);
  end loop;
end $$;

grant insert, delete on public.concierge_drift_syncers to authenticated;
drop policy if exists "Admins and managers add" on public.concierge_drift_syncers;
create policy "Admins and managers add" on public.concierge_drift_syncers for insert to authenticated
  with check (is_authorized_user() and coalesce(current_user_role(), '') in ('admin', 'manager'));
drop policy if exists "Admins and managers remove" on public.concierge_drift_syncers;
create policy "Admins and managers remove" on public.concierge_drift_syncers for delete to authenticated
  using (is_authorized_user() and coalesce(current_user_role(), '') in ('admin', 'manager'));

create or replace function public.drift_can_sync()
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select is_authorized_user() and not is_partner()
     and exists (select 1 from concierge_drift_syncers s where s.email = lower(current_user_email()));
$$;

-- Compare the account's two repos.
create or replace function public.drift_scan_request(p_account_name text)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare v_acc record; v_id uuid; k text := lower(trim(p_account_name));
begin
  if not is_authorized_user() or is_partner() then raise exception 'not authorized'; end if;
  select * into v_acc from concierge_accounts where lower(trim(name)) = k limit 1;
  if not found then raise exception 'account not found'; end if;
  if coalesce(trim(v_acc.prod_repo_url), '') = '' or coalesce(trim(v_acc.sandbox_repo_url), '') = '' then
    raise exception 'set both the production and the sandbox repo on the account first';
  end if;
  select id into v_id from concierge_drift_scans where account_key = k and status in ('queued', 'running');
  if found then return v_id; end if;
  if exists (select 1 from concierge_drift_syncs where account_key = k and status in ('queued', 'running')) then
    raise exception 'a sync is running for this account: compare again when it has finished';
  end if;
  insert into concierge_drift_scans (account_key, account_name, prod_repo_url, prod_repo_branch,
                                     sandbox_repo_url, sandbox_repo_branch, requested_by)
  values (k, trim(v_acc.name), trim(v_acc.prod_repo_url), nullif(trim(v_acc.prod_repo_branch), ''),
          trim(v_acc.sandbox_repo_url), nullif(trim(v_acc.sandbox_repo_branch), ''), current_user_email())
  returning id into v_id;
  return v_id;
end $$;

-- Sync the picked components: production's version to the sandbox. Only people on the list.
create or replace function public.drift_sync_request(p_scan_id uuid, p_keys text[], p_ticket_id text default null)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare v_scan record; v_id uuid; v_keys text[]; v_ok int;
begin
  if not drift_can_sync() then raise exception 'you are not on the list of people who can sync drift'; end if;
  select * into v_scan from concierge_drift_scans where id = p_scan_id;
  if not found or v_scan.status <> 'ready' then raise exception 'that comparison is not ready'; end if;
  if exists (select 1 from concierge_drift_scans where account_key = v_scan.account_key and created_at > v_scan.created_at) then
    raise exception 'there is a newer comparison: reload and pick from it';
  end if;
  if p_ticket_id is not null and not exists
     (select 1 from tickets where id = p_ticket_id and lower(trim(account)) = v_scan.account_key) then
    raise exception 'that ticket is not on this account';
  end if;
  select array_agg(distinct x) into v_keys from unnest(p_keys) x;
  if coalesce(cardinality(v_keys), 0) = 0 then raise exception 'pick at least one component'; end if;
  select count(*) into v_ok from concierge_drift_items where scan_id = p_scan_id and selectable and key = any (v_keys);
  if v_ok <> cardinality(v_keys) then raise exception 'some of the picked components cannot be synced'; end if;
  if exists (select 1 from concierge_drift_syncs where account_key = v_scan.account_key and status in ('queued', 'running')) then
    raise exception 'a sync is already running for this account';
  end if;
  insert into concierge_drift_syncs (scan_id, account_key, ticket_id, keys, requested_by)
  values (p_scan_id, v_scan.account_key, p_ticket_id, v_keys, current_user_email()) returning id into v_id;
  return v_id;
end $$;

-- Put back the sandbox versions a finished sync replaced.
create or replace function public.drift_undo_request(p_sync_id uuid)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare v_sync record; v_id uuid;
begin
  if not drift_can_sync() then raise exception 'you are not on the list of people who can sync drift'; end if;
  select * into v_sync from concierge_drift_syncs where id = p_sync_id;
  if not found or v_sync.status <> 'done' or v_sync.undo_of is not null then raise exception 'only a finished sync can be undone'; end if;
  if exists (select 1 from concierge_drift_syncs where undo_of = p_sync_id and status in ('queued', 'running', 'done')) then
    raise exception 'that sync was already undone';
  end if;
  if exists (select 1 from concierge_drift_syncs where account_key = v_sync.account_key and status in ('queued', 'running')) then
    raise exception 'a sync is already running for this account';
  end if;
  insert into concierge_drift_syncs (scan_id, account_key, ticket_id, undo_of, keys, requested_by)
  values (v_sync.scan_id, v_sync.account_key, v_sync.ticket_id, v_sync.id, v_sync.keys, current_user_email())
  returning id into v_id;
  return v_id;
end $$;

-- The worker takes the next job (service role only).
create or replace function public.drift_claim()
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  update concierge_drift_syncs s set status = 'running', progress = 'Starting'
   where s.id = (select id from concierge_drift_syncs where status = 'queued' order by created_at limit 1 for update skip locked)
  returning jsonb_build_object('kind', 'sync', 'row', to_jsonb(s)) into v;
  if v is not null then return v; end if;
  update concierge_drift_scans s set status = 'running', progress = 'Starting'
   where s.id = (select id from concierge_drift_scans where status = 'queued' order by created_at limit 1 for update skip locked)
  returning jsonb_build_object('kind', 'scan', 'row', to_jsonb(s)) into v;
  return v;
end $$;

revoke all on function public.drift_can_sync(), public.drift_scan_request(text), public.drift_sync_request(uuid, text[], text),
  public.drift_undo_request(uuid), public.drift_claim() from public, anon, authenticated;
grant execute on function public.drift_can_sync(), public.drift_scan_request(text), public.drift_sync_request(uuid, text[], text),
  public.drift_undo_request(uuid) to authenticated;
grant execute on function public.drift_claim() to service_role;
