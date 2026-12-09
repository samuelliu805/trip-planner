begin;
grant execute on function public.create_trip(text,date,date,text,text,integer) to authenticated;
create extension if not exists pgtap with schema extensions;

select plan(10);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values (
  '00000000-0000-0000-0000-000000000000',
  '9f000000-0000-4000-8000-000000000002',
  'authenticated', 'authenticated', 'journey-endpoint-test@example.invalid', '', now(),
  '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now()
);

create temporary table endpoint_state (key text primary key, id uuid not null);
grant all on table endpoint_state to authenticated;

select set_config(
  'request.jwt.claims',
  '{"sub":"9f000000-0000-4000-8000-000000000002","role":"authenticated"}',
  true
);
set local role authenticated;

insert into endpoint_state (key, id)
select 'trip', public.create_trip('Journey order fixture', '2026-12-01', '2026-12-01', 'UTC', 'USD', 1);

insert into endpoint_state (key, id)
select 'variant', id from public.route_variants
where trip_id = (select id from endpoint_state where key = 'trip') and is_primary;

insert into endpoint_state (key, id)
select 'day', id from public.trip_days
where variant_id = (select id from endpoint_state where key = 'variant');

reset role;
set constraints all immediate;

insert into public.itinerary_items(id,trip_id,variant_id,day_id,type,title,details,sort_order)
select '00000000-0000-4000-8000-000000000091', d.trip_id,d.variant_id,d.id,'transport','Train',
  '{"mode":"train","origin":"Old station","destination":"East","departureTime":"08:00",
    "ideaSegments":[{"origin":"Old station","originPlace":{"provider":"google","providerPlaceId":"station-1","displayName":"Old station","latitude":10,"longitude":30}}]}'::jsonb,5
from (select t.id, t.variant_id, v.trip_id from public.trip_days t
      join public.route_variants v on v.id=t.variant_id where t.id=(select id from endpoint_state where key='day')) d;
create temp view endpoints as select i.*, p.provider_place_id from public.itinerary_items i
  left join public.places p on p.id=i.place_id
  where i.details->>'flightEndpointParentId'='00000000-0000-4000-8000-000000000091';
select is((select count(*) from endpoints),2::bigint,'a train creates two stops on the Plan day');
select is((select id::text from endpoints where title='Old station'),'f4b0de9b-f867-5f58-8033-d7355671fdcb','browser and database derive the same stop identity');
select is((select provider_place_id from endpoints where title='Old station'),'station-1','legacy segment snapshot resolves the station');
insert into public.itinerary_items(id,trip_id,variant_id,day_id,type,title,sort_order)
select '00000000-0000-4000-8000-000000000092', trip_id,variant_id,day_id,'activity','Museum',10
from public.itinerary_items where id='00000000-0000-4000-8000-000000000091';
set local role authenticated;
select public.reorder_itinerary_items_v2(
  (select id from endpoint_state where key='trip'), d.id, array[
    'f4b0de9b-f867-5f58-8033-d7355671fdcb','00000000-0000-4000-8000-000000000092',
    '904cddf1-e270-5e67-a1bb-b2f330bb1587','00000000-0000-4000-8000-000000000091'
  ]::uuid[], d.items_version, gen_random_uuid())
from public.trip_days d where d.id=(select id from endpoint_state where key='day');
reset role;
select ok((select bool_and(details @> '{"journeyEndpointManualOrder":true}'::jsonb) from endpoints),
  'reordering records explicit endpoint positions');
update public.itinerary_items set details=details || '{"origin":"New station","originPlace":null}'::jsonb
where id='00000000-0000-4000-8000-000000000091';
select ok(exists(select from endpoints where title='New station' and place_id is null),'text edit discards the previous coordinates');
select is((select sort_order from endpoints where title='East'),2,'untouched arrival retains its position');
update public.itinerary_items set type='flight', details=details || '{
 "origin":"West","originPlace":{"provider":"google","providerPlaceId":"west","displayName":"West","latitude":20,"longitude":44},
 "destination":"North","destinationPlace":{"provider":"amap","providerPlaceId":"north","displayName":"North","latitude":50,"longitude":60}}'::jsonb
where id='00000000-0000-4000-8000-000000000091';
select is((select array_agg(provider_place_id order by sort_order) from endpoints),array['west','north'],'both provider places are replaced together');
select is((select sort_order from endpoints where id='904cddf1-e270-5e67-a1bb-b2f330bb1587'),2,'editing both endpoints preserves the manual position');
update public.itinerary_items set details=details || '{"origin":null,"originPlace":null}'::jsonb where id='00000000-0000-4000-8000-000000000091';
select is((select array_agg(title) from endpoints),array['North'],'clearing one endpoint removes only its stop');
delete from public.itinerary_items where id='00000000-0000-4000-8000-000000000091';
select is((select count(*) from endpoints),0::bigint,'removing the parent cleans up the remaining stop');
select * from finish();
rollback;
