-- 073_account_prod_sandbox_repos.sql
-- Each Concierge account names two GitHub repos: production (optional) and sandbox.
-- A deep dive from code started from the account's repos verifies the ticket against
-- production first, then against sandbox; with no production repo it skips straight to
-- sandbox. The commit each repo was read at is kept on the dive (the checkpoint), and
-- sandbox drift from production is recorded for the reviewer.

-- Account repos ----------------------------------------------------------------------------
alter table public.concierge_accounts
  add column if not exists prod_repo_url text,
  add column if not exists prod_repo_branch text,
  add column if not exists sandbox_repo_url text,
  add column if not exists sandbox_repo_branch text;

-- The old single "project repository" becomes the sandbox repo where none is set yet.
update public.concierge_accounts
   set sandbox_repo_url = code_repo_url, sandbox_repo_branch = code_repo_branch
 where sandbox_repo_url is null and coalesce(trim(code_repo_url), '') <> '';

-- What a deep dive read, and at which commit -----------------------------------------------
alter table public.ticket_code_dives
  add column if not exists prod_repo_url text,
  add column if not exists prod_repo_branch text,
  add column if not exists prod_commit text,
  add column if not exists sandbox_repo_url text,
  add column if not exists sandbox_repo_branch text,
  add column if not exists sandbox_commit text,
  add column if not exists drift_files text[] not null default '{}';

alter table public.ticket_code_dives drop constraint if exists ticket_code_dives_code_source_check;
alter table public.ticket_code_dives add constraint ticket_code_dives_code_source_check
  check (code_source in ('incident_zip', 'incident_repo', 'project_repo', 'prod_repo', 'sandbox_repo'));

-- Start a deep dive. With no zip and no incident repository, the account's production and
-- sandbox repos are used. Same signature as 054, so grants and callers are unchanged.
create or replace function public.code_dive_start(
  p_ticket_id text, p_attachment_id text default null,
  p_repo_url text default null, p_repo_branch text default null,
  p_ba_email text default null, p_architect_email text default null, p_developer_email text default null)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_ticket record; v_acc record; v_id text; v_me text := current_user_email();
  v_from_account boolean;
begin
  perform public.partner_guard(public.partner_ticket_ok(p_ticket_id));
  if not is_authorized_user() then raise exception 'not authorized'; end if;
  select * into v_ticket from tickets where id = p_ticket_id;
  if not found then raise exception 'ticket not found'; end if;
  select * into v_acc from concierge_accounts
   where lower(trim(name)) = lower(trim(coalesce(v_ticket.account, ''))) limit 1;
  v_from_account := p_attachment_id is null and coalesce(trim(p_repo_url), '') = '';
  if v_from_account and coalesce(trim(v_acc.prod_repo_url), '') = ''
     and coalesce(trim(v_acc.sandbox_repo_url), '') = '' then
    raise exception 'set the production or sandbox repo on the account, attach the code as a zip, or give its repository';
  end if;
  if p_attachment_id is not null and not exists
     (select 1 from ticket_attachments where id = p_attachment_id and ticket_id = p_ticket_id) then
    raise exception 'that attachment is not on this ticket';
  end if;
  if exists (select 1 from ticket_code_dives where ticket_id = p_ticket_id
             and stage not in ('developer', 'rejected', 'error')) then
    raise exception 'a deep dive is already open on this ticket';
  end if;
  insert into ticket_code_dives (ticket_id, pending_action, incident_attachment_id,
      incident_repo_url, incident_repo_branch, project_repo_url, project_repo_branch,
      prod_repo_url, prod_repo_branch, sandbox_repo_url, sandbox_repo_branch,
      ba_email, architect_email, developer_email, created_by)
  values (p_ticket_id, 'start', p_attachment_id,
      nullif(trim(p_repo_url), ''), nullif(trim(p_repo_branch), ''),
      -- a zip or incident repo is still compared with the sandbox (or the old project repo)
      case when v_from_account then null
           else coalesce(nullif(trim(v_acc.sandbox_repo_url), ''), v_acc.code_repo_url) end,
      case when v_from_account then null
           when coalesce(trim(v_acc.sandbox_repo_url), '') <> '' then v_acc.sandbox_repo_branch
           else v_acc.code_repo_branch end,
      case when v_from_account then nullif(trim(v_acc.prod_repo_url), '') end,
      case when v_from_account then nullif(trim(v_acc.prod_repo_branch), '') end,
      case when v_from_account then nullif(trim(v_acc.sandbox_repo_url), '') end,
      case when v_from_account then nullif(trim(v_acc.sandbox_repo_branch), '') end,
      lower(coalesce(nullif(trim(p_ba_email), ''), v_acc.dd_ba_email)),
      lower(coalesce(nullif(trim(p_architect_email), ''), v_acc.dd_architect_email)),
      lower(coalesce(nullif(trim(p_developer_email), ''), v_acc.dd_developer_email)),
      v_me)
  returning id into v_id;
  if (select ba_email from ticket_code_dives where id = v_id) is null
     or (select architect_email from ticket_code_dives where id = v_id) is null then
    raise exception 'name the BA and the architect / tech lead (or set them on the account)';
  end if;
  return v_id;
end $$;
