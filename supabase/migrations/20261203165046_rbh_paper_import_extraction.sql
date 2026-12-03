begin;

create schema if not exists teamworkt_internal;
create table teamworkt_internal.paper_report_scans (
  request_id uuid primary key,
  actor_id uuid not null,
  organization_id uuid not null,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  extracted boolean not null default false
);
alter table teamworkt_internal.paper_report_scans enable row level security;
revoke all on teamworkt_internal.paper_report_scans from public, anon, authenticated;
create index paper_report_scans_actor_date on teamworkt_internal.paper_report_scans (actor_id, created_at);
create index paper_report_scans_org_date on teamworkt_internal.paper_report_scans (organization_id, created_at);

create function public.rbh_reserve_paper_scan(p_request uuid, p_actor uuid, p_org uuid,
  p_daily integer default 20, p_monthly integer default 100)
returns text language plpgsql security definer set search_path = '' as $$
begin
  if p_request is null or p_actor is null or p_org is null then
    raise exception 'INVALID_PAPER_SCAN';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('paper scan actor:' || p_actor::text, 0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('paper scan org:' || p_org::text, 0));

  if exists (select 1 from teamworkt_internal.paper_report_scans where request_id = p_request) then
    return 'duplicate';
  end if;
  if exists (select 1 from teamworkt_internal.paper_report_scans
    where actor_id = p_actor and finished_at is null and created_at > now() - interval '2 minutes') then
    return 'busy';
  end if;
  if (select count(*) from teamworkt_internal.paper_report_scans
      where actor_id = p_actor and created_at >= date_trunc('day', now(), 'UTC')) >= least(20,greatest(1,coalesce(p_daily,20)))
    or (select count(*) from teamworkt_internal.paper_report_scans
      where organization_id = p_org and created_at >= date_trunc('month', now(), 'UTC')) >= least(100,greatest(1,coalesce(p_monthly,100))) then
    return 'limited';
  end if;

  insert into teamworkt_internal.paper_report_scans (request_id, actor_id, organization_id)
  values (p_request, p_actor, p_org);
  return 'reserved';
end;
$$;

create function public.rbh_finish_paper_scan(p_request uuid, p_actor uuid, p_extracted boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update teamworkt_internal.paper_report_scans
     set finished_at = now(), extracted = p_extracted
   where request_id = p_request and actor_id = p_actor and finished_at is null;
  return found;
end;
$$;

revoke all on function public.rbh_reserve_paper_scan(uuid, uuid, uuid, integer, integer) from public, anon, authenticated;
revoke all on function public.rbh_finish_paper_scan(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.rbh_reserve_paper_scan(uuid, uuid, uuid, integer, integer) to service_role;
grant execute on function public.rbh_finish_paper_scan(uuid, uuid, boolean) to service_role;

commit;
