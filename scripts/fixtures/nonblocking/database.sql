BEGIN;

-- Compatible UUID test identities also exercise CloudBase's text identity adapter.
INSERT INTO auth.users(id,email) VALUES
  ('00000000-0000-4000-8000-000000000001','nonblocking-a@example.invalid'),
  ('00000000-0000-4000-8000-000000000002','nonblocking-b@example.invalid');
CREATE TEMP TABLE nonblocking_state (name text PRIMARY KEY, value text);
GRANT ALL ON nonblocking_state TO authenticated;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-000000000001","role":"authenticated"}',true);
SET LOCAL ROLE authenticated;
INSERT INTO nonblocking_state SELECT 'trip',public.create_trip_v3('Nonblocking fixture','UTC','USD','en',2,'2026-10-10','2026-10-11',gen_random_uuid())::text;
INSERT INTO nonblocking_state SELECT 'variant',id::text FROM public.route_variants WHERE trip_id=(SELECT value::uuid FROM nonblocking_state WHERE name='trip') AND is_primary;

-- New transport endpoint stops participate in owner routing, never as extra public cards.
SAVEPOINT transport_stops;
DO $test$
DECLARE
  trip uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='trip');
  variant uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='variant');
  day uuid:=(SELECT id FROM public.trip_days WHERE variant_id=variant AND day_number=1);
  journey uuid:=gen_random_uuid(); museum uuid:=gen_random_uuid();
  departure uuid; arrival uuid; token uuid; cards jsonb; route_id uuid;
  payload jsonb:='{"type":"transport","title":"Coach","scheduleKind":"none","details":{
    "mode":"bus","origin":"Pier","destination":"Terminal",
    "originPlace":{"provider":"google","providerPlaceId":"pier","displayName":"Pier","latitude":42,"longitude":140},
    "destinationPlace":{"provider":"google","providerPlaceId":"terminal","displayName":"Terminal","latitude":43,"longitude":141}
  }}';
BEGIN
  PERFORM public.save_itinerary_item_v3(trip,variant,day,museum,
    '{"type":"activity","title":"Museum","scheduleKind":"none","details":{},
      "placeSnapshot":{"provider":"google","providerPlaceId":"museum","displayName":"Museum","latitude":41,"longitude":139,"coordinateSystem":"wgs84"}}', '[]', ARRAY[museum],
    NULL,(SELECT items_version FROM public.trip_days WHERE id=day),museum,NULL);
  PERFORM public.save_itinerary_item_v3(trip,variant,day,journey,payload,'[]',ARRAY[museum,journey],
    NULL,(SELECT items_version FROM public.trip_days WHERE id=day),journey,NULL);
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;
  SELECT id INTO STRICT departure FROM public.itinerary_items WHERE day_id=day
    AND details->>'flightEndpointParentId'=journey::text AND details->>'flightEndpointRole'='departure';
  SELECT id INTO STRICT arrival FROM public.itinerary_items WHERE day_id=day
    AND details->>'flightEndpointParentId'=journey::text AND details->>'flightEndpointRole'='arrival';
  PERFORM public.reorder_itinerary_items_v2(trip,day,ARRAY[departure,museum,arrival,journey],
    (SELECT items_version FROM public.trip_days WHERE id=day),gen_random_uuid());
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;
  BEGIN
    PERFORM public.reorder_itinerary_items_v2(trip,day,ARRAY[arrival,museum,departure,journey],
      (SELECT items_version FROM public.trip_days WHERE id=day),gen_random_uuid());
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION 'accepted transport arrival before departure';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    IF SQLERRM <> 'FLIGHT_ARRIVAL_MUST_FOLLOW_DEPARTURE' THEN RAISE; END IF;
  END;
  route_id:=(public.save_day_route_plan_v2(trip,day,variant,ARRAY[departure,arrival],
    ARRAY['bus'],0,gen_random_uuid())->>'planId')::uuid;
  token:=(public.create_share_page_v4(variant,(SELECT version FROM public.route_variants WHERE id=variant),gen_random_uuid())->>'publicToken')::uuid;
  payload:=jsonb_set(payload,'{details,origin}','"Harbor"');
  payload:=jsonb_set(payload,'{details,originPlace}',
    '{"provider":"google","providerPlaceId":"harbor","displayName":"Harbor","latitude":43,"longitude":142}');
  PERFORM public.save_itinerary_item_v3(trip,variant,day,journey,payload,'[]',
    ARRAY[departure,museum,arrival,journey],(SELECT version FROM public.itinerary_items WHERE id=journey),
    (SELECT items_version FROM public.trip_days WHERE id=day),gen_random_uuid(),NULL);
  SET CONSTRAINTS ALL IMMEDIATE;
  IF NOT EXISTS (SELECT FROM public.itinerary_items i JOIN public.places p ON p.id=i.place_id
    JOIN public.day_route_stops s ON s.item_id=i.id
    WHERE s.plan_id=route_id AND i.id=departure AND i.sort_order=0 AND i.title='Harbor'
      AND p.provider_place_id='harbor' AND i.details @> '{"journeyEndpointManualOrder":true}')
    OR NOT EXISTS (SELECT FROM public.itinerary_items WHERE id=arrival AND sort_order=2)
    THEN RAISE EXCEPTION 'changed stop broke route identity or order'; END IF;
  IF NOT EXISTS (SELECT FROM public.day_route_calculations WHERE plan_id=route_id AND version=1
      AND config_signature='stale-place' AND calculated_legs='[]'::jsonb)
    THEN RAISE EXCEPTION 'first in-flight calculation not invalidated'; END IF;
  BEGIN
    PERFORM public.save_day_route_calculation_v2(trip,route_id,'old','[{"position":1}]',80,20,'routes-v1',1,0,gen_random_uuid());
    RAISE EXCEPTION 'accepted old first calculation after place replacement';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL;
  END;
  PERFORM public.save_day_route_plan_v2(trip,day,variant,ARRAY[departure,museum,arrival],
    ARRAY['walk','walk'],1,gen_random_uuid());
  PERFORM public.save_day_route_calculation_v2(trip,route_id,'before-correction',
    '[{"position":1},{"position":2}]',100,40,'routes-v1',2,1,gen_random_uuid());
  -- Two corrections to the same provider ID must advance the version twice.
  FOR correction IN 1..2 LOOP
    payload:=jsonb_set(payload,'{details,originPlace,longitude}',to_jsonb(142+correction));
    PERFORM public.save_itinerary_item_v3(trip,variant,day,journey,payload,'[]',
      ARRAY[departure,museum,arrival,journey],(SELECT version FROM public.itinerary_items WHERE id=journey),
      (SELECT items_version FROM public.trip_days WHERE id=day),gen_random_uuid(),NULL);
    SET CONSTRAINTS ALL IMMEDIATE;
    IF NOT EXISTS (SELECT FROM public.day_route_calculations WHERE plan_id=route_id
        AND version=2+correction AND config_signature='stale-place'
        AND calculated_legs='[{"position":2}]'::jsonb AND total_distance_meters=0
        AND total_duration_seconds IS NULL)
      OR NOT EXISTS (SELECT FROM public.itinerary_items i JOIN public.places p ON p.id=i.place_id
        WHERE i.id=departure AND p.longitude=142+correction)
      THEN RAISE EXCEPTION 'incorrect coordinate or adjacent segment invalidation %',correction; END IF;
  END LOOP;
  BEGIN
    PERFORM public.save_day_route_calculation_v2(trip,route_id,'late',
      '[{"position":1},{"position":2}]',90,20,'routes-v1',2,2,gen_random_uuid());
    RAISE EXCEPTION 'late calculation overwrote newer coordinates';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL;
  END;
  PERFORM public.save_day_route_calculation_v2(trip,route_id,'newest',
    '[{"position":1},{"position":2}]',101,41,'routes-v1',2,4,gen_random_uuid());
  IF NOT EXISTS (SELECT FROM public.day_route_calculations WHERE plan_id=route_id AND version=5
      AND config_signature='newest') THEN RAISE EXCEPTION 'fresh calculation failed'; END IF;
  cards:=public.get_public_share_page_v3(token)#>'{days,0,items}';
  IF jsonb_array_length(cards) IS DISTINCT FROM 2 OR
    (SELECT count(*) FROM jsonb_array_elements(cards) item WHERE item->>'type'='transport')<>1 OR
    EXISTS (SELECT FROM jsonb_array_elements(cards) item WHERE item ? 'flightEndpoint')
    THEN RAISE EXCEPTION 'extra or missing public transport card'; END IF;
  PERFORM public.delete_trip_v3(trip,(SELECT version FROM public.trips WHERE id=trip),
    (SELECT content_version FROM public.trips WHERE id=trip),gen_random_uuid());
  IF EXISTS (SELECT FROM public.trips WHERE id=trip)
    OR EXISTS (SELECT FROM public.day_route_calculations WHERE plan_id=route_id)
    THEN RAISE EXCEPTION 'deleting a trip with routed stops did not cascade'; END IF;
END $test$;
ROLLBACK TO SAVEPOINT transport_stops;

-- Exercise the actual owner RPCs used by planner history on both providers.
SAVEPOINT rental_history;
DO $test$
DECLARE
  trip uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='trip');
  variant uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='variant');
  day uuid:=(SELECT id FROM public.trip_days where variant_id=variant and day_number=1);
  rental uuid:=gen_random_uuid(); museum uuid:=gen_random_uuid(); stepid uuid;
  token uuid; page jsonb; version_before bigint; item_version bigint;
  rental_data jsonb := '{"type":"car_rental","title":"Pickup","scheduleKind":"none","details":{"action":"pickup"}}'::jsonb;
  i integer; old_ref text;
BEGIN
  PERFORM public.save_itinerary_item_v3(trip,variant,day,museum,'{"type":"activity","title":"Museum","scheduleKind":"none","details":{}}'::jsonb, '[]'::jsonb, ARRAY[museum], NULL, (SELECT items_version FROM public.trip_days WHERE id=day), museum, NULL);
  PERFORM public.save_itinerary_item_v3(trip,variant,day,rental,rental_data,'[]'::jsonb,ARRAY[museum,rental],NULL,(SELECT items_version FROM public.trip_days WHERE id=day), rental,NULL);
  token:=(public.create_share_page_v4(variant,(SELECT version FROM public.route_variants WHERE id=variant),gen_random_uuid())->>'publicToken')::uuid;
  old_ref:=public.get_public_share_page_v3(token)#>>'{days,0,items,1,ref}';
  IF old_ref IS NULL THEN RAISE EXCEPTION 'missing rental on public page'; END IF;
  -- Reorder, undo, redo. Read the same public link after each operation.
  FOR i IN 1..3 LOOP
    PERFORM public.reorder_itinerary_items_v2(target_trip_id=>trip,target_day_id=>day,ordered_item_ids=>CASE WHEN i=2 THEN ARRAY[museum,rental] ELSE ARRAY[rental,museum] END,expected_items_version=>(SELECT items_version FROM public.trip_days WHERE id=day),target_operation_id=>gen_random_uuid());
    page:=public.get_public_share_page_v3(token);
    IF (page#>>'{days,0,items,0,type}') IS DISTINCT FROM (CASE WHEN i=2 THEN 'activity' ELSE 'car_rental' END) THEN RAISE EXCEPTION 'public order failed at step %',i; END IF;
  END LOOP;
  -- Each restore uses a new operation ID and the same item ID. Retry the
  -- restore with the original operation ID to simulate a lost response.
  FOR i IN 1..3 LOOP
    SELECT items_version INTO version_before FROM public.trip_days WHERE id=day;
    SELECT version INTO item_version FROM public.itinerary_items WHERE id=rental;
    PERFORM public.delete_itinerary_item_v2(trip,variant,rental,item_version,version_before,gen_random_uuid());
    IF jsonb_array_length(public.get_public_share_page_v3(token)#>'{days,0,items}')<>1 THEN RAISE EXCEPTION 'delete missing on public page'; END IF;
    SELECT items_version INTO version_before FROM public.trip_days WHERE id=day;
    stepid:=gen_random_uuid();
    PERFORM public.save_itinerary_item_v3(trip,variant,day,rental,rental_data,'[]'::jsonb,ARRAY[rental,museum],NULL,version_before,stepid,NULL);
    PERFORM public.save_itinerary_item_v3(trip,variant,day,rental,rental_data,'[]'::jsonb,ARRAY[rental,museum],NULL,version_before,stepid,NULL);
    page:=public.get_public_share_page_v3(token);
    IF jsonb_array_length(page#>'{days,0,items}')<>2 OR page#>>'{days,0,items,0,ref}' IS DISTINCT FROM old_ref OR page#>>'{days,0,items,0,type}' IS DISTINCT FROM 'car_rental' THEN RAISE EXCEPTION 'restore missing original ref/order'; END IF;
    IF (SELECT count(*) FROM public.trip_history WHERE trip_id=trip AND operation_id=stepid)<>1 THEN RAISE EXCEPTION 'duplicate restore'; END IF;
  END LOOP;
END $test$;
ROLLBACK TO SAVEPOINT rental_history;

DO $test$
DECLARE trip uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='trip');
  variant uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='variant');
  op uuid:=gen_random_uuid(); before_version bigint; result jsonb; replay jsonb;
BEGIN
  SELECT days_version INTO before_version FROM public.route_variants WHERE id=variant;
  result:=public.insert_variant_day_v3(trip,variant,1,before_version,op);
  IF result->>'dayId'<>op::text OR NOT EXISTS(SELECT 1 FROM public.trip_days WHERE id=op AND variant_id=variant) THEN RAISE EXCEPTION 'insert identity mismatch'; END IF;
  replay:=public.insert_variant_day_v3(trip,variant,1,before_version,op);
  IF replay<>result OR (SELECT count(*) FROM public.trip_days WHERE variant_id=variant)<>3 THEN RAISE EXCEPTION 'insert replay duplicated a day'; END IF;
  IF (SELECT date FROM public.trip_days WHERE id=op)<>'2026-10-09'::date THEN RAISE EXCEPTION 'front insertion date regression'; END IF;
  BEGIN
    PERFORM public.insert_variant_day_v3(trip,variant,2,before_version,gen_random_uuid());
    RAISE EXCEPTION 'stale insert accepted';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  INSERT INTO nonblocking_state VALUES('day',op::text);
END $test$;

-- Sources in another Plan must remain supported by the copy RPC.
RESET ROLE;
INSERT INTO public.route_variants(id,trip_id,name,color,is_primary)
  SELECT '00000000-0000-4000-8000-000000000020',value::uuid,'Source','#166534',false FROM nonblocking_state WHERE name='trip';
INSERT INTO public.trip_days(id,variant_id,day_number,date) VALUES
  ('00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000020',1,NULL);
INSERT INTO public.itinerary_items(id,trip_id,variant_id,day_id,type,title,sort_order)
  SELECT '00000000-0000-4000-8000-000000000022',value::uuid,'00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000021','activity','Copy source',0 FROM nonblocking_state WHERE name='trip';
SET LOCAL ROLE authenticated;

DO $test$
DECLARE trip uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='trip');
  variant uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='variant');
  day uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='day');
  source uuid:='00000000-0000-4000-8000-000000000022'; copied uuid:=gen_random_uuid();
  op uuid:=gen_random_uuid(); day_version bigint; source_version bigint; result jsonb; share jsonb; token uuid;
BEGIN
  SELECT items_version INTO day_version FROM public.trip_days WHERE id=day;
  SELECT version INTO source_version FROM public.itinerary_items WHERE id=source;
  share:=public.create_share_page_v4(variant,(SELECT version FROM public.route_variants WHERE id=variant),gen_random_uuid());
  token:=(share->>'publicToken')::uuid;
  result:=public.copy_itinerary_items_v4(trip,variant,ARRAY[source],ARRAY[source_version],'{}'::uuid[],'{}'::bigint[],day,true,day_version,op,ARRAY[copied]);
  IF result->'itemIds'<>to_jsonb(ARRAY[copied]) OR NOT EXISTS(SELECT 1 FROM public.itinerary_items WHERE id=copied AND day_id=day AND title='Copy source') THEN RAISE EXCEPTION 'copy identity mismatch'; END IF;
  IF public.copy_itinerary_items_v4(trip,variant,ARRAY[source],ARRAY[source_version],'{}'::uuid[],'{}'::bigint[],day,true,day_version,op,ARRAY[copied])<>result THEN RAISE EXCEPTION 'copy replay mismatch'; END IF;
  IF (SELECT count(*) FROM public.itinerary_items WHERE day_id=day)<>1 THEN RAISE EXCEPTION 'copy replay duplicated item'; END IF;
  IF token IS NULL OR jsonb_array_length(jsonb_path_query_array(public.get_public_share_page_v3(token),'$.days[*].items[*] ? (@.title == "Copy source")'))<>1 THEN RAISE EXCEPTION 'published snapshot missed copied content'; END IF;
  IF position(copied::text in public.get_public_share_page_v3(token)::text)>0 THEN RAISE EXCEPTION 'public projection exposed private identity'; END IF;
  IF (SELECT count(*) FROM public.trip_history WHERE trip_id=trip AND operation_id=op)<>1 THEN RAISE EXCEPTION 'copy replay duplicated history'; END IF;
  BEGIN
    PERFORM public.copy_itinerary_items_v4(trip,variant,ARRAY[source],ARRAY[source_version+1],'{}'::uuid[],'{}'::bigint[],day,true,(SELECT items_version FROM public.trip_days WHERE id=day),gen_random_uuid(),ARRAY[gen_random_uuid()]);
    RAISE EXCEPTION 'stale source accepted';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  BEGIN
    PERFORM public.copy_itinerary_items_v4(trip,variant,ARRAY[source,source],ARRAY[source_version,source_version],'{}'::uuid[],'{}'::bigint[],day,true,(SELECT items_version FROM public.trip_days WHERE id=day),gen_random_uuid(),ARRAY[gen_random_uuid(),gen_random_uuid()]);
    RAISE EXCEPTION 'duplicate source accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
END $test$;

-- Ready uploads finish after text saves without replacing text or committing another
-- uploader's drafts. The transport is a local schema adapter, not a storage service.
RESET ROLE;
INSERT INTO public.assets(id,owner_id,object_key,media_kind,mime_type,byte_size,sha256,status,finalized_at)
VALUES
 ('00000000-0000-4000-8000-000000000030','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000030/original','pdf','application/pdf',8,repeat('a',64),'ready',now()),
 ('00000000-0000-4000-8000-000000000031','00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002/00000000-0000-4000-8000-000000000031/original','pdf','application/pdf',8,repeat('b',64),'ready',now());
INSERT INTO public.asset_links(asset_id,owner_id,trip_id,itinerary_item_id,display_filename,sort_order,draft_session_id,draft_expires_at)
SELECT asset.id,asset.owner_id,trip.value::uuid,'00000000-0000-4000-8000-000000000022','fixture.pdf',CASE asset.id WHEN '00000000-0000-4000-8000-000000000030' THEN 0 ELSE 1 END,
 '00000000-0000-4000-8000-000000000032',now()+interval '1 hour'
FROM public.assets asset CROSS JOIN nonblocking_state trip WHERE trip.name='trip';
SET LOCAL ROLE authenticated;
DO $test$
DECLARE trip uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='trip');
  item uuid:='00000000-0000-4000-8000-000000000022'; op uuid:=gen_random_uuid(); before_version bigint; result jsonb;
  bind_op uuid:=gen_random_uuid(); share_op uuid:=gen_random_uuid(); delete_op uuid:=gen_random_uuid();
  versioned jsonb; shared jsonb; deleted jsonb; ref text; link_version bigint;
BEGIN
  SELECT version INTO before_version FROM public.itinerary_items WHERE id=item;
  result:=public.commit_attachment_session_v3(trip,item,'itinerary','00000000-0000-4000-8000-000000000032',op);
  IF jsonb_array_length(result)<>1 OR (result->0->>'draft')::boolean THEN RAISE EXCEPTION 'binding missed own ready file'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.asset_links WHERE asset_id='00000000-0000-4000-8000-000000000031' AND draft_session_id IS NOT NULL) THEN RAISE EXCEPTION 'binding committed foreign upload'; END IF;
  IF (SELECT version FROM public.itinerary_items WHERE id=item)<>before_version OR (SELECT title FROM public.itinerary_items WHERE id=item)<>'Copy source' THEN RAISE EXCEPTION 'binding overwrote text/version'; END IF;
  IF public.commit_attachment_session_v3(trip,item,'itinerary','00000000-0000-4000-8000-000000000032',op)<>result THEN RAISE EXCEPTION 'binding replay mismatch'; END IF;
  IF (SELECT count(*) FROM public.trip_history WHERE operation_id=op AND trip_id=trip)<>1 THEN RAISE EXCEPTION 'binding duplicated history'; END IF;
  versioned:=public.commit_attachment_session_v4(trip,item,'itinerary','00000000-0000-4000-8000-000000000032',bind_op);
  IF versioned->'attachments'<>result OR (versioned->>'attachmentsVersion')::bigint<>2 THEN RAISE EXCEPTION 'versioned binding mismatch'; END IF;
  IF public.commit_attachment_session_v4(trip,item,'itinerary','00000000-0000-4000-8000-000000000032',bind_op)<>versioned THEN RAISE EXCEPTION 'versioned bind replay mismatch'; END IF;
  ref:=result->0->>'publicRef'; link_version:=(result->0->>'version')::bigint;
  shared:=public.mutate_attachment_collection_v1(trip,item,'itinerary','share',ref,link_version,NULL,true,share_op);
  IF (shared->>'attachmentsVersion')::bigint<>3 OR NOT (shared->'attachments'->0->>'includeInShare')::boolean THEN RAISE EXCEPTION 'share did not version complete collection'; END IF;
  IF public.mutate_attachment_collection_v1(trip,item,'itinerary','share',ref,link_version,NULL,true,share_op)<>shared THEN RAISE EXCEPTION 'share replay mismatch'; END IF;
  BEGIN
    PERFORM public.mutate_attachment_collection_v1(trip,item,'itinerary','delete',ref,link_version,NULL,false,gen_random_uuid());
    RAISE EXCEPTION 'stale delete accepted';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  deleted:=public.mutate_attachment_collection_v1(trip,item,'itinerary','delete',ref,(shared->'attachments'->0->>'version')::bigint,NULL,false,delete_op);
  IF (deleted->>'attachmentsVersion')::bigint<>4 OR deleted->'attachments'<>'[]'::jsonb THEN RAISE EXCEPTION 'delete collection/version mismatch'; END IF;
  IF public.mutate_attachment_collection_v1(trip,item,'itinerary','delete',ref,(shared->'attachments'->0->>'version')::bigint,NULL,false,delete_op)<>deleted THEN RAISE EXCEPTION 'delete replay mismatch'; END IF;
  IF public.commit_attachment_session_v4(trip,item,'itinerary','00000000-0000-4000-8000-000000000032',bind_op)<>versioned THEN RAISE EXCEPTION 'old bind ACK changed after delete'; END IF;
  IF EXISTS(SELECT 1 FROM public.asset_links WHERE public_ref=ref) OR (SELECT version FROM public.itinerary_items WHERE id=item)<>before_version THEN RAISE EXCEPTION 'attachment delete altered text or resurrected link'; END IF;
  IF public.read_attachment_collection_v1(trip,item,'itinerary')<>deleted THEN RAISE EXCEPTION 'collection read mixed versions or restored a deleted file'; END IF;
END $test$;

SAVEPOINT day_photo_test;
RESET ROLE;
INSERT INTO public.assets(id,owner_id,object_key,media_kind,mime_type,byte_size,sha256,status,finalized_at)
SELECT id::uuid, '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001/' || id || '/original',
  'image','image/jpeg',80,repeat(hash,64),'ready',now()
FROM (VALUES ('00000000-0000-4000-8000-000000000033','c'),
             ('00000000-0000-4000-8000-000000000034','d')) fixture(id,hash);
INSERT INTO public.asset_links(asset_id,owner_id,trip_id,itinerary_item_id,display_filename,sort_order,include_in_share)
SELECT a.id,a.owner_id,t.value::uuid,'00000000-0000-4000-8000-000000000022','day.jpg',
  CASE WHEN right(a.id::text,1)='3' THEN 2 ELSE 3 END, right(a.id::text,1)='3'
FROM public.assets a CROSS JOIN nonblocking_state t
WHERE t.name='trip' AND a.id IN ('00000000-0000-4000-8000-000000000033','00000000-0000-4000-8000-000000000034');
SET LOCAL ROLE authenticated;
DO $test$
DECLARE
  trip uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='trip');
  variant uuid:='00000000-0000-4000-8000-000000000020';
  day uuid:='00000000-0000-4000-8000-000000000021';
  ref text; hidden text; choice jsonb; invalid jsonb; share jsonb; token uuid;
  op uuid:=gen_random_uuid(); version_before bigint; other uuid; page jsonb;
BEGIN
  SELECT public_ref INTO STRICT ref FROM public.asset_links WHERE asset_id='00000000-0000-4000-8000-000000000033';
  SELECT public_ref INTO STRICT hidden FROM public.asset_links WHERE asset_id='00000000-0000-4000-8000-000000000034';
  SELECT version INTO version_before FROM public.route_variants WHERE id=variant;
  choice:=jsonb_build_object(day,ref);
  FOREACH invalid IN ARRAY ARRAY[jsonb_build_object(day,hidden),jsonb_build_object(gen_random_uuid(),ref)] LOOP
    BEGIN
      PERFORM public.create_share_page_v5(variant,version_before,gen_random_uuid(),invalid,requested_show_attachments=>true);
      RAISE EXCEPTION 'private or wrong-day attachment allowed';
    EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  END LOOP;
  BEGIN
    PERFORM public.create_share_page_v5(variant,version_before,gen_random_uuid(),choice);
    RAISE EXCEPTION 'attachment allowed with attachments disabled';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  share:=public.create_share_page_v5(variant,version_before,op,choice,requested_template_id=>'ethereal',
    requested_show_place_photos=>false,requested_show_attachments=>true);
  IF share->'dayPhotos' IS DISTINCT FROM choice OR
    public.create_share_page_v5(variant,version_before,op,choice,requested_template_id=>'ethereal',
      requested_show_place_photos=>false,requested_show_attachments=>true) IS DISTINCT FROM share
    THEN RAISE EXCEPTION 'owner selection missing or replay changed'; END IF;
  token:=(share->>'publicToken')::uuid;
  page:=public.get_public_share_page_v3(token);
  IF page#>>'{days,0,dayPhotoRef}' IS DISTINCT FROM ref OR page::text LIKE '%'||hidden||'%'
    OR page::text LIKE '%'||day::text||'%' THEN RAISE EXCEPTION 'day photo projection or privacy failed'; END IF;
  other:=(public.create_share_page_v4(variant,version_before,gen_random_uuid(),requested_show_attachments=>true)->>'publicToken')::uuid;
  IF public.get_public_share_page_v3(other)#>>'{days,0,dayPhotoRef}' IS NOT NULL
    THEN RAISE EXCEPTION 'day selection leaked across share pages'; END IF;
  op:=gen_random_uuid();
  share:=public.update_share_page_v5((share->>'id')::uuid,1,op,
    '{}','overview',true,true,true,true,true,true,false,NULL,NULL,'ethereal',1,true,'current_share_page',requested_show_attachments=>true);
  IF public.update_share_page_v5((share->>'id')::uuid,1,op,
    '{}','overview',true,true,true,true,true,true,false,NULL,NULL,'ethereal',1,true,'current_share_page',requested_show_attachments=>true) IS DISTINCT FROM share THEN
    RAISE EXCEPTION 'day photo update replay changed'; END IF;
  IF public.get_public_share_page_v3(token)#>>'{days,0,dayPhotoRef}' IS NOT NULL OR (share->>'version')::int <> 2
    THEN RAISE EXCEPTION 'photo-only reset must advance the page version'; END IF;
  PERFORM public.update_share_page_v5((share->>'id')::uuid,2,gen_random_uuid(),choice,'overview',
    true,true,true,true,true,true,false,NULL,NULL,'ethereal',1,true,'current_share_page',requested_show_attachments=>true);
  IF public.get_public_share_page_v3(token)#>>'{days,0,dayPhotoRef}' IS DISTINCT FROM ref
    THEN RAISE EXCEPTION 'photo-only update missing'; END IF;
  PERFORM public.mutate_attachment_collection_v1(trip,'00000000-0000-4000-8000-000000000022',
    'itinerary','share',ref,1,NULL,false,gen_random_uuid());
  IF public.get_public_share_page_v3(token)::text LIKE '%'||ref||'%'
    THEN RAISE EXCEPTION 'revoked attachment still public'; END IF;
END $test$;
ROLLBACK TO day_photo_test;

DO $test$
DECLARE trip uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='trip');
  source public.route_variants%ROWTYPE; copy_op uuid:=gen_random_uuid(); blank_op uuid:=gen_random_uuid();
  copied_day_id uuid:=gen_random_uuid(); item_id uuid:=gen_random_uuid(); day_map jsonb; item_map jsonb; result jsonb;
BEGIN
  SELECT * INTO source FROM public.route_variants WHERE id='00000000-0000-4000-8000-000000000020';
  day_map:=jsonb_build_object('00000000-0000-4000-8000-000000000021',copied_day_id);
  item_map:=jsonb_build_object('00000000-0000-4000-8000-000000000022',item_id);
  result:=public.create_route_variant_v4(trip,source.id,'Stable copy','#2563eb',copy_op,true,source.version,source.days_version,source.items_version,source.content_version,day_map,item_map);
  IF result->>'variantId'<>copy_op::text OR NOT EXISTS(SELECT 1 FROM public.itinerary_items WHERE id=item_id AND variant_id=copy_op AND day_id=copied_day_id AND title='Copy source') THEN RAISE EXCEPTION 'Plan copy identity mismatch'; END IF;
  IF public.create_route_variant_v4(trip,source.id,'Stable copy','#2563eb',copy_op,true,source.version,source.days_version,source.items_version,source.content_version,day_map,item_map)<>result THEN RAISE EXCEPTION 'Plan copy replay mismatch'; END IF;
  IF (SELECT count(*) FROM public.trip_history WHERE operation_id=copy_op AND trip_id=trip)<>1 THEN RAISE EXCEPTION 'Plan copy duplicated history'; END IF;
  result:=public.create_route_variant_v4(trip,source.id,'Stable blank','#d97706',blank_op,false,source.version,source.days_version,source.items_version,source.content_version,jsonb_build_object('00000000-0000-4000-8000-000000000021',gen_random_uuid()),'{}');
  IF result->>'variantId'<>blank_op::text OR (SELECT count(*) FROM public.trip_days WHERE variant_id=blank_op)<>1 OR EXISTS(SELECT 1 FROM public.itinerary_items WHERE variant_id=blank_op) THEN RAISE EXCEPTION 'Blank Plan identity/content mismatch'; END IF;
  BEGIN
    PERFORM public.create_route_variant_v4(trip,source.id,'Stale copy','#7c3aed',gen_random_uuid(),true,source.version,source.days_version,source.items_version,source.content_version+1,day_map,item_map);
    RAISE EXCEPTION 'stale Plan source accepted';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  BEGIN
    PERFORM public.create_route_variant_v4(trip,source.id,'Invalid mapping','#7c3aed',gen_random_uuid(),true,source.version,source.days_version,source.items_version,source.content_version,'{}',item_map);
    RAISE EXCEPTION 'missing Plan mapping accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
END $test$;

SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-000000000002","role":"authenticated"}',true);
DO $test$
BEGIN
  IF EXISTS(SELECT 1 FROM public.trips WHERE id=(SELECT value::uuid FROM nonblocking_state WHERE name='trip')) THEN RAISE EXCEPTION 'foreign trip exposed'; END IF;
  BEGIN
    PERFORM public.insert_variant_day_v3((SELECT value::uuid FROM nonblocking_state WHERE name='trip'),(SELECT value::uuid FROM nonblocking_state WHERE name='variant'),1,1,gen_random_uuid());
    RAISE EXCEPTION 'foreign insert permitted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.commit_attachment_session_v3((SELECT value::uuid FROM nonblocking_state WHERE name='trip'),'00000000-0000-4000-8000-000000000022','itinerary','00000000-0000-4000-8000-000000000032',gen_random_uuid());
    RAISE EXCEPTION 'foreign binding permitted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.read_attachment_collection_v1((SELECT value::uuid FROM nonblocking_state WHERE name='trip'),'00000000-0000-4000-8000-000000000022','itinerary');
    RAISE EXCEPTION 'foreign attachment read permitted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $test$;
RESET ROLE;
DO $test$
BEGIN
  IF has_function_privilege('anon','public.insert_variant_day_v3(uuid,uuid,integer,bigint,uuid)','EXECUTE')
    OR has_function_privilege('anon','public.create_route_variant_v4(uuid,uuid,text,text,uuid,boolean,bigint,bigint,bigint,bigint,jsonb,jsonb)','EXECUTE')
    OR has_function_privilege('authenticated','app_private.duplicate_route_variant_stable(uuid,uuid,text,text,uuid,jsonb,jsonb)','EXECUTE')
    OR has_function_privilege('anon','public.copy_itinerary_items_v4(uuid,uuid,uuid[],bigint[],uuid[],bigint[],uuid,boolean,bigint,uuid,uuid[])','EXECUTE') THEN RAISE EXCEPTION 'anonymous write RPC exposed'; END IF;
END $test$;
-- A write after the publisher's last snapshot (e.g. a deferred trigger)
-- must be visible to the anonymous reader on the very next request.
INSERT INTO public.itinerary_items(id,trip_id,variant_id,day_id,type,title,details,sort_order)
  SELECT gen_random_uuid(), trip_id, variant_id, day_id, 'car_rental', 'Rental', '{"action":"pickup"}', 1
  FROM public.itinerary_items WHERE day_id=(SELECT value::uuid FROM nonblocking_state WHERE name='day') LIMIT 1;
DO $test$
DECLARE
  token uuid;
  day uuid:=(SELECT value::uuid FROM nonblocking_state WHERE name='day');
BEGIN
  SELECT public_token INTO STRICT token FROM public.public_itinerary_links WHERE variant_id=(SELECT value::uuid FROM nonblocking_state WHERE name='variant');
  PERFORM set_config('test.share_token', token::text, true);
  UPDATE public.itinerary_items SET sort_order=CASE WHEN type='car_rental' THEN 0 ELSE 1 END WHERE day_id=day;
END $test$;
SET LOCAL ROLE anon;
DO $test$
DECLARE page jsonb:=public.get_public_share_page_v3(current_setting('test.share_token')::uuid);
BEGIN
  IF page #>> '{days,0,items,0,type}' IS DISTINCT FROM 'car_rental'
    OR page #>> '{days,0,items,1,title}' IS DISTINCT FROM 'Copy source'
  THEN RAISE EXCEPTION 'public refresh missed live rental order'; END IF;
END $test$;
RESET ROLE;
UPDATE public.public_itinerary_links SET revoked_at=now() WHERE public_token=current_setting('test.share_token')::uuid;
SET LOCAL ROLE anon;
DO $test$
BEGIN
  IF public.get_public_share_page_v3(current_setting('test.share_token')::uuid) IS DISTINCT FROM '{"available":false}'::jsonb
  THEN RAISE EXCEPTION 'revoked page is readable'; END IF;
END $test$;
ROLLBACK;
