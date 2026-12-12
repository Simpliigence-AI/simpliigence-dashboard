-- 063: views that run with owner rights (security_invoker off) skip RLS, so the
-- restrictive partner policies from 061 never applied to them. Wrap each one so
-- a partner sees only rows in their scope (or nothing), with commercial and
-- people columns blanked. Staff (is_partner() = false) get identical results.
do $$
declare
  r record;
  def text;
  cols text;
  filt text;
  blank text[];
begin
  for r in
    select c.oid, c.relname
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'v'
      and coalesce(array_to_string(c.reloptions, ','), '') not like '%security_invoker=true%'
  loop
    def := regexp_replace(pg_get_viewdef(r.oid), ';\s*$', '');
    -- skip if already wrapped (re-run safety)
    if def ~ '_partner_v\.' then continue; end if;

    blank := '{}';
    filt := 'not public.is_partner()';
    case r.relname
      when 'v_concierge_home_accounts' then
        filt := 'not public.is_partner() or _partner_v.id in (select unnest(public.partner_accounts()))';
        blank := array['billing_model','monthly_rate','owner_email','fixed_amount','tm_amount',
                       'month_billing','below_floor','billing_floor','billing_month'];
      when 'v_concierge_home_tickets' then
        filt := 'not public.is_partner() or lower(btrim(_partner_v.account)) in (select unnest(public.partner_account_names()))';
      when 'v_concierge_calendar_events' then
        filt := 'not public.is_partner() or _partner_v.concierge_account_id in (select unnest(public.partner_accounts()))';
      when 'v_concierge_account_domains' then
        filt := 'not public.is_partner() or _partner_v.account_id in (select unnest(public.partner_accounts()))';
      when 'v_delivery_home_projects' then
        filt := 'not public.is_partner() or public.partner_pipeline_ok(_partner_v.pipeline_id)';
        blank := array['owner'];
      when 'v_project_timeline' then
        filt := 'not public.is_partner() or public.partner_pipeline_ok(_partner_v.id)';
        blank := array['owner'];
      else null;
    end case;

    select string_agg(
             case when a.attname = any(blank)
                  then format('case when public.is_partner() then null else _partner_v.%I end as %I', a.attname, a.attname)
                  else format('_partner_v.%I', a.attname) end,
             ', ' order by a.attnum)
      into cols
      from pg_attribute a
     where a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped;

    execute format('create or replace view public.%I with (security_invoker = false) as select %s from (%s) _partner_v where %s',
                   r.relname, cols, def, filt);
  end loop;
end $$;

-- Owner-rights table functions that return staff/people data: partners get nothing
-- (ticket_audit_trail: only for tickets in the partner's scope). The guard is
-- spliced into each body so result ordering is untouched.
do $$
declare
  f record;
  body text;
begin
  for f in
    select p.proname, p.prosrc, pg_get_functiondef(p.oid) def
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('report_ta_daily_log_june', 'referral_jobs', 'ticket_audit_trail')
      and p.prosrc !~ 'is_partner'
  loop
    if f.proname = 'ticket_audit_trail' then
      body := replace(f.prosrc, 'select is_authorized_user() as ok',
        'select is_authorized_user() and (not public.is_partner() or public.partner_ticket_ok(p_ticket_id)) as ok');
    elsif f.proname = 'report_ta_daily_log_june' then
      body := replace(f.prosrc, 'WHERE t.log_date', 'WHERE not public.is_partner() AND t.log_date');
    else
      body := E'\n  select * from (' || regexp_replace(f.prosrc, ';\s*$', '') || E'\n  ) _partner_f where not public.is_partner();\n';
    end if;
    if body = f.prosrc then raise exception 'guard not inserted into %', f.proname; end if;
    execute replace(f.def, f.prosrc, body);
  end loop;
end $$;
