-- Extend only the append-only journal. Keep historical documents and the original RLS policies.
set local lock_timeout='4s';
alter table public.stay_folio_events
  drop constraint stay_folio_events_kind_check,
  add constraint stay_folio_events_kind_check check (kind in
    ('group','link','company','venue','event','stage','service','cancel','route','receipt','statement','delivery',
     'invoice','credit','reversal','checkout'));
create unique index stay_document_numbers on public.stay_folio_events
 (tenant_id,property_id,(details->>'number')) where kind in ('invoice','credit');
create unique index stay_single_document on public.stay_folio_events
 (tenant_id,property_id,subject,kind) where kind in ('invoice','credit','checkout');
create unique index stay_single_reversal on public.stay_folio_events
 (tenant_id,property_id,subject,(details->>'key')) where kind='reversal';
create index stay_collection_date on public.stay_folio_events
 (tenant_id,property_id,recorded_at) where kind in ('receipt','reversal','credit');
