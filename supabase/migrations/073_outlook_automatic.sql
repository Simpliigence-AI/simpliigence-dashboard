-- 073 · Outlook is read automatically for a project's PM and BA (21 Dec 2026)
--
-- Raghu's call as tenant admin: these are company mailboxes and the Graph app
-- already holds Mail.Read, so nobody has to switch their own mailbox on.
-- Naming someone PM or BA on a project turns the read on for them. It stops on
-- its own when they are no longer PM or BA on any live project, because
-- delivery-extract only reads the mailboxes of current members.
create or replace function public.delivery_member_outlook_on() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into delivery_user_connections (email, outlook_enabled, outlook_enabled_at)
  values (new.email, true, now())
  on conflict (email) do update set
    outlook_enabled = true,
    outlook_enabled_at = coalesce(delivery_user_connections.outlook_enabled_at, now()),
    updated_at = now()
  where delivery_user_connections.outlook_enabled is not true;
  return new;
end $$;
revoke all on function public.delivery_member_outlook_on() from public, anon, authenticated;

drop trigger if exists delivery_member_outlook_on on public.delivery_project_members;
create trigger delivery_member_outlook_on
  after insert or update of email on public.delivery_project_members
  for each row execute function public.delivery_member_outlook_on();

-- Anyone already named.
insert into public.delivery_user_connections (email, outlook_enabled, outlook_enabled_at)
select distinct email, true, now() from public.delivery_project_members
on conflict (email) do update set outlook_enabled = true, updated_at = now();

-- It is no longer a personal switch.
revoke execute on function public.delivery_outlook_set(boolean) from authenticated;

-- Attachments on project email become project documents (delivery-mail-docs).
alter table public.delivery_documents drop constraint if exists delivery_documents_source_check;
alter table public.delivery_documents add constraint delivery_documents_source_check
  check (source in ('upload', 'generated', 'link', 'sharepoint', 'notetaker', 'email'));

do $$
begin
  perform cron.unschedule('delivery-mail-docs') where exists (select 1 from cron.job where jobname = 'delivery-mail-docs');
  perform cron.schedule('delivery-mail-docs', '50 * * * *', $cron$
    SELECT net.http_post(
      url := 'https://mhmxlubithnidopmkwgt.supabase.co/functions/v1/delivery-mail-docs',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'SUPABASE_ANON_KEY'),
        'X-Cron-Secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'DELIVERY_CRON_SECRET')),
      body := '{"action":"run"}'::jsonb,
      timeout_milliseconds := 150000);
  $cron$);
end $$;
