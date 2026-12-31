set local lock_timeout='3s';
set local statement_timeout='30s';
do $roles$
begin
 if current_user<>'postgres' or not exists (select from pg_roles where rolname='saas_control_owner'
    and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb))
    or exists(select from pg_auth_members where roleid='saas_control_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole))
 then raise exception 'Unexpected platform role'; end if;
 grant saas_control_owner to postgres with admin false,inherit false,set true granted by postgres;
end $roles$;
set local role saas_control_owner;


-- The global supplier is separate from each tenant's billing recipient.
-- No backfill, no changes to the existing receipt or contract.
create table saas_control.gst_profiles(
 scope text primary key, tenant_id uuid unique references saas_control.tenant_lifecycle(tenant_id),
 revision int not null check(revision>0), details jsonb not null,
 updated_by bigint not null, updated_at timestamptz not null default statement_timestamp(),
 check (scope=coalesce(tenant_id::text,'supplier'))
);
create table saas_control.gst_issues(
 invoice_id uuid primary key references saas_control.invoices(id),
 tenant_id uuid not null references saas_control.tenant_lifecycle(tenant_id),
 registration text not null, fiscal_year int not null, seq int not null check(seq between 1 and 999999),
 serial varchar(16) not null, document jsonb not null, issued_at timestamptz not null,
 unique(registration,fiscal_year,seq),unique(registration,serial)
);
create index gst_business_history on saas_control.gst_issues(tenant_id,issued_at desc);
create trigger gst_preserve before update or delete on saas_control.gst_issues
 for each row execute function saas_control.immutable_record();
alter table saas_control.gst_profiles enable row level security;
alter table saas_control.gst_profiles force row level security;
alter table saas_control.gst_issues enable row level security;
alter table saas_control.gst_issues force row level security;
create policy gst_profiles_owner on saas_control.gst_profiles to saas_control_owner using(true) with check(true);
create policy gst_issues_owner on saas_control.gst_issues to saas_control_owner using(true) with check(true);
revoke all on saas_control.gst_profiles,saas_control.gst_issues from public,anon,authenticated,service_role,app_tenant_runtime;

create function saas_control.gst_valid(g text,st text)
returns boolean language plpgsql immutable set search_path=pg_catalog as $$
declare abc constant text:='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'; x int; total int:=0;
begin
 if g is null or st is null or left(g,2)<>st or g!~'^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' then return false; end if;
 for i in 1..14 loop
  x:=(strpos(abc,substr(g,i,1))-1)*case when i%2=0 then 2 else 1 end;
  total:=total+x/36+x%36;
 end loop;
 return right(g,1)=substr(abc,1+(36-total%36)%36,1);
end $$;
revoke all on function saas_control.gst_valid(text,text) from public,anon,authenticated,service_role,app_tenant_runtime;

create function saas_control.legal_billing(sid uuid,sv bigint,tid uuid,op text,expected int,body jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare actor bigint; k text; prev int; seller jsonb; buyer jsonb; srev int; brev int;
begin
 if tid is null or op is null or op not in ('read','supplier','recipient') then raise insufficient_privilege; end if;
 actor:=saas_control.authorize(sid,sv,'tenants.get',tid);
 perform saas_control.authorize(sid,sv,'invoices.create',tid);
 if not exists(select from saas_control.tenant_lifecycle where tenant_id=tid) then raise insufficient_privilege; end if;
 if op<>'read' then
   if op='supplier' then
     perform saas_control.authorize(sid,sv,'plans.create',null);
     perform saas_control.authorize(sid,sv,'invoices.create',null);
     k:='supplier';
   else k:=tid::text; end if;
   perform pg_advisory_xact_lock(hashtextextended('gst/'||k,0));
   select revision into prev from saas_control.gst_profiles where scope=k;
   if expected is distinct from coalesce(prev,0) then raise exception 'TASK8_GST_CONFLICT'; end if;
   if not coalesce(jsonb_typeof(body)='object' and length(body::text)<3500
     and length(btrim(body->>'name')) between 2 and 100 and length(btrim(body->>'address')) between 5 and 160
     and body->>'pin' ~ '^[1-9][0-9]{5}$' and body->>'state' ~ '^(0[1-9]|1[0-9]|2[0-4]|26|27|29|3[0-8])$'
     and ((body->>'mode'='regular' and saas_control.gst_valid(body->>'gstin',body->>'state'))
       or (body->>'mode'='unregistered' and coalesce(body->>'gstin','')=''))
     and (op='recipient' or body->>'mode'='unregistered' or (
       body->>'series' ~ '^[A-Z][A-Z0-9]{0,3}$' and body->>'sac' ~ '^99[0-9]{4}$'
       and (body->>'rateBps')::int between 1 and 10000
       and length(btrim(body->>'signatory')) between 2 and 70 and body->'standard'='true'::jsonb)),false)
     then raise invalid_parameter_value; end if;
   insert into saas_control.gst_profiles(scope,tenant_id,revision,details,updated_by)
    values(k,case when op='recipient' then tid end,expected+1,body,actor)
    on conflict(scope) do update set revision=excluded.revision,details=excluded.details,
      updated_by=actor,updated_at=statement_timestamp();
   insert into saas_control.audit_events(actor_id,tenant_id,operation,before_evidence,after_evidence,request_digest)
    values(actor,case when op='recipient' then tid end,'billing.'||op,jsonb_build_object('revision',expected),
      jsonb_build_object('revision',expected+1,'mode',body->>'mode'),saas_control.digest(body));
 end if;
 select details,revision into seller,srev from saas_control.gst_profiles where scope='supplier';
 select details,revision into buyer,brev from saas_control.gst_profiles where tenant_id=tid;
 return jsonb_build_object('supplier',seller,'recipient',buyer,'supplierVersion',coalesce(srev,0),'recipientVersion',coalesce(brev,0),
   'issued',coalesce((select jsonb_agg(jsonb_build_object('id',g.invoice_id,'number',g.serial,'issued',g.issued_at,
     'tax',i.tax_minor,'total',i.total_minor) order by g.issued_at desc,g.seq desc)
     from saas_control.gst_issues g join saas_control.invoices i on i.id=g.invoice_id and i.tenant_id=g.tenant_id where g.tenant_id=tid),'[]'::jsonb));
end $$;

-- Issue in the same transaction as a real, administrator-confirmed receipt.
-- Existing preview transactions roll back the number as well as the term.
create function saas_control.gst_attach() returns trigger language plpgsql
 set search_path=pg_catalog,saas_control as $$
declare seller jsonb; buyer jsonb; fy int; n int; num text; reg text; st text; dest text; rate int; breakdown jsonb;
begin
 perform pg_advisory_xact_lock_shared(hashtextextended('gst/supplier',0));
 select details into seller from saas_control.gst_profiles where scope='supplier';
 if seller is null or seller->>'mode'<>'regular' then
   if new.tax_minor<>0 or coalesce((new.snapshot->>'taxBps')::int,0)<>0 then raise exception 'TASK8_GST_SUPPLIER'; end if;
   return new;
 end if;
 perform pg_advisory_xact_lock_shared(hashtextextended('gst/'||new.tenant_id::text,0));
 select details into buyer from saas_control.gst_profiles where tenant_id=new.tenant_id;
 if buyer is null then raise exception 'TASK8_GST_RECIPIENT'; end if;
 reg:=seller->>'gstin'; st:=seller->>'state'; dest:=buyer->>'state'; rate:=(seller->>'rateBps')::int;
 if not coalesce(new.currency='INR' and new.amount_minor>0 and new.snapshot->'taxReviewed'='true'::jsonb
    and (new.snapshot->>'taxBps')::int=rate and new.tax_minor=floor((new.amount_minor::numeric*rate+5000)/10000)
    and new.total_minor=new.amount_minor+new.tax_minor and new.tax_minor>0,false)
   then raise exception 'TASK8_GST_RATE'; end if;
 if buyer->>'gstin'=reg then raise exception 'TASK8_GST_RECIPIENT'; end if;
 -- Split the already rounded invoice tax. Assign a remaining paisa to the local component.
 breakdown:=case when st=dest then jsonb_build_object('cgst',new.tax_minor/2,
    case when st in ('04','26','31','35','38') then 'utgst' else 'sgst' end,new.tax_minor-new.tax_minor/2)
    else jsonb_build_object('igst',new.tax_minor) end;
 fy:=extract(year from (new.created_at at time zone 'Asia/Kolkata')-interval '3 months')::int;
 perform pg_advisory_xact_lock(hashtextextended('gst/series/'||reg||'/'||fy,0));
 select coalesce(max(seq),0)+1 into n from saas_control.gst_issues where registration=reg and fiscal_year=fy;
 if n>999999 then raise exception 'TASK8_GST_SERIES'; end if;
 num:=(seller->>'series')||'/'||to_char(fy%100,'FM00')||to_char((fy+1)%100,'FM00')||'/'||lpad(n::text,6,'0');
 insert into saas_control.gst_issues(invoice_id,tenant_id,registration,fiscal_year,seq,serial,issued_at,document)
  values(new.id,new.tenant_id,reg,fy,n,num,new.created_at,
   jsonb_build_object('serial',num,'supplier',seller,'recipient',buyer,'taxes',breakdown));
 insert into saas_control.audit_events(actor_id,tenant_id,operation,after_evidence,request_digest)
  values(new.created_by,new.tenant_id,'billing.issue',jsonb_build_object('invoiceId',new.id,'number',num),saas_control.digest(to_jsonb(new.id)));
 return new;
end $$;
revoke all on function saas_control.gst_attach() from public,anon,authenticated,service_role,app_tenant_runtime;
create trigger subscription_tax_invoice after insert on saas_control.invoices for each row
 when (new.snapshot->>'documentMode'='private_offline') execute function saas_control.gst_attach();

create function saas_control.gst_document(sid uuid,sv bigint,tid uuid,iid uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare item jsonb;
begin
 if tid is null or iid is null then raise insufficient_privilege; end if;
 perform saas_control.authorize(sid,sv,'tenants.get',tid);
 select document into item from saas_control.gst_issues where tenant_id=tid and invoice_id=iid;
 if item is null then return '{}'::jsonb; end if;
 perform saas_control.authorize(sid,sv,'invoices.create',tid);
 return jsonb_build_object('gst',item);
end $$;
revoke all on function saas_control.legal_billing(uuid,bigint,uuid,text,int,jsonb),saas_control.gst_document(uuid,bigint,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function saas_control.legal_billing(uuid,bigint,uuid,text,int,jsonb),saas_control.gst_document(uuid,bigint,uuid,uuid) to app_tenant_runtime;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
-- Recovery: disable new paid entries while reconciling, keep issued documents and the
-- trigger in place. Revert clients only with a compatible reader. Never renumber or drop history.
