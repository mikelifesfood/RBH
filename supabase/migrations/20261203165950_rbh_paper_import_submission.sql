begin;

alter table teamworkt_internal.paper_report_scans
  add column attachment_path text,
  add column attachment_sha256 text;

create table teamworkt_internal.paper_report_submissions (
  import_id uuid primary key,
  report_id uuid not null unique references public.reports(id) on delete cascade,
  attachment_id uuid references public.report_attachments(id) on delete set null,
  actor_id uuid not null,
  organization_id uuid not null,
  reviewed_at timestamptz not null default now(),
  source text not null default 'paper_import' check (source = 'paper_import'),
  submission_hash text not null
);
alter table teamworkt_internal.paper_report_submissions enable row level security;
revoke all on teamworkt_internal.paper_report_submissions from public, anon, authenticated;

create function public.rbh_list_paper_report_sites()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_org uuid := public.rbh_current_organization_id();
begin
  if public.rbh_current_user_active() is not true
    or public.rbh_current_app_role() not in ('admin','safety_manager') or v_org is null then
    raise exception 'IMPORT_FORBIDDEN' using errcode = '42501';
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'address',s.address)
    order by s.name,s.id) from public.job_sites s where s.organization_id=v_org and s.is_active is true), '[]'::jsonb);
end;
$$;

create function public.rbh_prepare_paper_attachment(
  p_import uuid, p_actor uuid, p_org uuid, p_sha text, p_mime text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  scan teamworkt_internal.paper_report_scans%rowtype;
  saved teamworkt_internal.paper_report_submissions%rowtype;
  v_path text;
begin
  if not exists (select 1 from public.profiles p where p.id=p_actor and p.is_active is true
    and p.access_deleted_at is null and p.app_role in ('admin','safety_manager')
    and coalesce(p.current_organization_id,p.organization_id)=p_org)
    or not exists (select 1 from public.teamworkt_installation_context c
      where c.singleton is true and c.organization_id=p_org) then
    raise exception 'IMPORT_FORBIDDEN';
  end if;
  select * into scan from teamworkt_internal.paper_report_scans where request_id=p_import for update;
  if not found or scan.actor_id is distinct from p_actor or scan.organization_id is distinct from p_org
    or scan.extracted is not true then
    raise exception 'IMPORT_NOT_FOUND';
  end if;
  if p_sha is null or p_sha !~ '^[a-f0-9]{64}$' or p_mime is null or p_mime not in ('image/jpeg','image/png') then
    raise exception 'INVALID_ATTACHMENT';
  end if;
  v_path := 'paper-import/'||p_org::text||'/'||p_import::text||
    case when p_mime='image/png' then '.png' else '.jpg' end;
  if scan.attachment_sha256 is not null and
    (scan.attachment_sha256 is distinct from p_sha or scan.attachment_path is distinct from v_path) then
    raise exception 'IMPORT_IMAGE_MISMATCH';
  end if;
  select * into saved from teamworkt_internal.paper_report_submissions where import_id=p_import;
  if found then
    return jsonb_build_object('path', v_path, 'already_uploaded', true);
  end if;
  if scan.created_at < now() - interval '24 hours' then
    raise exception 'IMPORT_EXPIRED';
  end if;
  update teamworkt_internal.paper_report_scans set attachment_path=v_path,attachment_sha256=p_sha
    where request_id=p_import;
  return jsonb_build_object('path', v_path, 'already_uploaded', false);
end;
$$;

create function public.rbh_submit_paper_report(
  p_import uuid, p_actor uuid, p_org uuid, p_sha text, p_mime text, p_bytes bigint,
  p_site uuid, p_payload jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  prepared jsonb;
  v_path text;
  fingerprint text;
  saved teamworkt_internal.paper_report_submissions%rowtype;
  v_site_code text;
  receipt jsonb;
  v_report uuid;
  v_attachment uuid;
begin
  if p_payload is null or jsonb_typeof(p_payload)<>'object' or length(p_payload::text)>64000
    or p_bytes is null or p_bytes<1 or p_bytes>10485760 then
    raise exception 'INVALID_REPORT_PAYLOAD';
  end if;
  -- This also locks the extraction row until the whole report transaction commits.
  prepared := public.rbh_prepare_paper_attachment(p_import,p_actor,p_org,p_sha,p_mime);
  v_path := prepared->>'path';
  fingerprint := md5(jsonb_build_object('payload',p_payload,'site',p_site)::text);
  select * into saved from teamworkt_internal.paper_report_submissions where import_id=p_import;
  if found then
    if saved.submission_hash is distinct from fingerprint then raise exception 'IMPORT_PAYLOAD_MISMATCH'; end if;
    return (select jsonb_build_object('id',r.id,'ref_no',r.ref_no,'duplicate',true)
      from public.reports r where r.id=saved.report_id);
  end if;
  if not exists (select 1 from storage.objects o where o.bucket_id='report-attachments' and o.name=v_path
    and o.metadata->>'size'=p_bytes::text and o.metadata->>'mimetype'=p_mime) then
    raise exception 'UPLOADED_FILE_NOT_FOUND';
  end if;
  if p_site is not null then
    select s.public_code into v_site_code from public.job_sites s
      where s.id=p_site and s.organization_id=p_org and s.is_active is true;
    if not found or v_site_code is null then raise exception 'INVALID_OR_INACTIVE_SITE_CODE'; end if;
  end if;
  receipt := public.submit_report(
    (p_payload - array['site_code','client_submission_key','offline_upload_token']) ||
    jsonb_strip_nulls(jsonb_build_object('client_submission_key',p_import,'site_code',v_site_code)));
  v_report := (receipt->>'id')::uuid;
  if (receipt->>'duplicate')::boolean is not false or not exists
    (select 1 from public.reports r where r.id=v_report and r.organization_id=p_org) then
    raise exception 'IMPORT_REPORT_ORGANIZATION_MISMATCH';
  end if;
  insert into public.report_attachments
    (report_id,organization_id,storage_path,file_name,mime_type,size_bytes)
    values (v_report,p_org,v_path,
      case when p_mime='image/png' then 'Original paper report.png' else 'Original paper report.jpg' end,
      p_mime,p_bytes)
    returning id into v_attachment;
  insert into teamworkt_internal.paper_report_submissions
    (import_id,report_id,attachment_id,actor_id,organization_id,submission_hash)
    values (p_import,v_report,v_attachment,p_actor,p_org,fingerprint);
  return receipt;
end;
$$;

-- Only service-side uploads may populate this prefix, even if a broad policy is added later.
create policy rbh_paper_original_service_insert on storage.objects as restrictive
  for insert to anon, authenticated with check (
    bucket_id<>'report-attachments' or split_part(name,'/',1)<>'paper-import'
  );
create policy rbh_paper_original_service_update on storage.objects as restrictive
  for update to anon, authenticated using (
    bucket_id<>'report-attachments' or split_part(name,'/',1)<>'paper-import'
  ) with check (
    bucket_id<>'report-attachments' or split_part(name,'/',1)<>'paper-import'
  );
create policy rbh_paper_original_service_delete on storage.objects as restrictive
  for delete to anon, authenticated using (
    bucket_id<>'report-attachments' or split_part(name,'/',1)<>'paper-import'
  );

-- Reuse the normal report attachment audience. Pending uploads have no metadata and remain service-only.
create policy rbh_read_finalized_paper_report_original on storage.objects
  for select to authenticated using (
    bucket_id='report-attachments' and split_part(name,'/',1)='paper-import'
    and public.rbh_current_user_active() is true
    and exists (select 1 from public.report_attachments a
      where a.storage_path=objects.name and a.organization_id=public.rbh_current_organization_id())
  );

create function public.rbh_expired_paper_attachments()
returns jsonb language sql security definer set search_path = '' as $$
  select coalesce(jsonb_agg(attachment_path), '[]'::jsonb)
    from (select s.attachment_path from teamworkt_internal.paper_report_scans s
      where s.created_at < now() - interval '25 hours' and s.attachment_path is not null
      and not exists (select 1 from teamworkt_internal.paper_report_submissions i where i.import_id=s.request_id)
      order by s.created_at limit 50) expired;
$$;

create function public.rbh_clear_expired_paper_attachments(p_paths text[])
returns void language plpgsql security definer set search_path = '' as $$
begin
  update teamworkt_internal.paper_report_scans s set attachment_path=null
    where s.created_at < now() - interval '25 hours' and s.attachment_path=any(p_paths)
    and not exists (select 1 from teamworkt_internal.paper_report_submissions i where i.import_id=s.request_id);
  delete from teamworkt_internal.paper_report_scans s
   where s.created_at < now() - interval '45 days' and s.attachment_path is null
     and not exists (select 1 from teamworkt_internal.paper_report_submissions i where i.import_id=s.request_id);
end;
$$;

revoke all on function public.rbh_list_paper_report_sites() from public, anon, authenticated;
grant execute on function public.rbh_list_paper_report_sites() to authenticated;
revoke all on function public.rbh_prepare_paper_attachment(uuid,uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function public.rbh_submit_paper_report(uuid,uuid,uuid,text,text,bigint,uuid,jsonb) from public,anon,authenticated;
revoke all on function public.rbh_expired_paper_attachments() from public,anon,authenticated;
revoke all on function public.rbh_clear_expired_paper_attachments(text[]) from public,anon,authenticated;
grant execute on function public.rbh_prepare_paper_attachment(uuid,uuid,uuid,text,text) to service_role;
grant execute on function public.rbh_submit_paper_report(uuid,uuid,uuid,text,text,bigint,uuid,jsonb) to service_role;
grant execute on function public.rbh_expired_paper_attachments() to service_role;
grant execute on function public.rbh_clear_expired_paper_attachments(text[]) to service_role;

commit;
