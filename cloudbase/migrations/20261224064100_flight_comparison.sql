-- Generated CloudBase migration from database/shared/migrations/20261224064100_flight_comparison.sql.

-- Edit the shared source and the minimal provider overlay, then rebuild.

BEGIN;

-- Existing comparison rows stay trip-wide. Only newly scoped rows carry a plan ID.
ALTER TABLE public.research_items
  ADD COLUMN flight_variant_id uuid,
  ADD COLUMN flight_details jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN archived boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT flight_details_object CHECK (jsonb_typeof(flight_details)='object'),
  ADD CONSTRAINT flight_variant_trip FOREIGN KEY (flight_variant_id,trip_id)
    REFERENCES public.route_variants(id,trip_id) ON DELETE SET NULL (flight_variant_id);
CREATE INDEX research_flight_scope ON public.research_items(trip_id,flight_variant_id,id) WHERE category='flight';

-- Keep the candidate recoverable on plan deletion. Never silently publish it in other plans.
CREATE FUNCTION app_private.retire_variant_flight() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  NEW.archived:=true;
  NEW.version:=OLD.version+1;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_private.retire_variant_flight() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER retire_variant_flight BEFORE UPDATE OF flight_variant_id ON public.research_items
  FOR EACH ROW WHEN (OLD.flight_variant_id IS NOT NULL AND NEW.flight_variant_id IS NULL)
  EXECUTE FUNCTION app_private.retire_variant_flight();

-- Local airport clocks can run backwards, even for same-calendar-day flights.
ALTER TABLE public.research_items DROP CONSTRAINT research_items_time_order,
  ADD CONSTRAINT research_items_time_order CHECK (
    category='flight' OR end_time IS NULL OR start_time IS NULL OR
    (start_date IS NOT NULL AND end_date IS NOT NULL AND end_date>start_date) OR end_time>=start_time);

-- Extend the shared save primitive so the existing history, attachment and version
-- machinery sees one complete edit. Omitted flight metadata survives web saves.
CREATE OR REPLACE FUNCTION public.save_research_item_v2(
  target_trip_id uuid,target_research_item_id uuid,expected_version bigint,
  requested_item jsonb,target_operation_id uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE operation_state jsonb; previous public.research_items%ROWTYPE; next_row public.research_items%ROWTYPE;
  next_id uuid:=coalesce(target_research_item_id,target_operation_id); changes jsonb; result jsonb;
  origin_id uuid; destination_id uuid; location_id uuid;
BEGIN
  operation_state:=app_private.begin_trip_operation(target_trip_id,target_operation_id,
    CASE WHEN expected_version IS NULL THEN 'research_item.create' ELSE 'research_item.save' END,
    'research_item',next_id,jsonb_build_object('expectedVersion',expected_version,'item',requested_item));
  IF (operation_state->>'replayed')::boolean THEN RETURN operation_state->'result'; END IF;
  IF expected_version IS NOT NULL THEN
    SELECT * INTO previous FROM public.research_items WHERE id=next_id AND trip_id=target_trip_id FOR UPDATE;
    IF NOT FOUND OR previous.version<>expected_version THEN
      RAISE EXCEPTION 'APP_CONFLICT' USING errcode='40001',detail='research_item'; END IF;
  END IF;
  IF expected_version IS NOT NULL AND previous.archived AND
     (nullif(current_setting('app.ai_connection',true),'') IS NULL OR
      (requested_item->>'archived')::boolean IS DISTINCT FROM false) THEN
    RAISE EXCEPTION 'APP_CONFLICT' USING errcode='40001',detail='research_item';
  END IF;
  IF requested_item ? 'originPlaceSnapshot' AND requested_item->'originPlaceSnapshot'<>'null'::jsonb THEN
    origin_id:=public.upsert_place_snapshot_v3(target_trip_id,requested_item#>>'{originPlaceSnapshot,provider}',
      requested_item#>>'{originPlaceSnapshot,providerPlaceId}',requested_item#>>'{originPlaceSnapshot,displayName}',
      coalesce(requested_item#>>'{originPlaceSnapshot,formattedAddress}',''),
      (requested_item#>>'{originPlaceSnapshot,latitude}')::double precision,
      (requested_item#>>'{originPlaceSnapshot,longitude}')::double precision,
      coalesce(requested_item#>>'{originPlaceSnapshot,coordinateSystem}','wgs84'),
      requested_item#>>'{originPlaceSnapshot,localityName}',requested_item#>>'{originPlaceSnapshot,localityKind}',
      requested_item#>>'{originPlaceSnapshot,countryCode}',requested_item#>>'{originPlaceSnapshot,administrativeAreaName}',
      requested_item#>>'{originPlaceSnapshot,localitySource}');
  ELSE origin_id:=nullif(requested_item->>'originPlaceId','')::uuid; END IF;
  IF requested_item ? 'destinationPlaceSnapshot' AND requested_item->'destinationPlaceSnapshot'<>'null'::jsonb THEN
    destination_id:=public.upsert_place_snapshot_v3(target_trip_id,requested_item#>>'{destinationPlaceSnapshot,provider}',
      requested_item#>>'{destinationPlaceSnapshot,providerPlaceId}',requested_item#>>'{destinationPlaceSnapshot,displayName}',
      coalesce(requested_item#>>'{destinationPlaceSnapshot,formattedAddress}',''),
      (requested_item#>>'{destinationPlaceSnapshot,latitude}')::double precision,
      (requested_item#>>'{destinationPlaceSnapshot,longitude}')::double precision,
      coalesce(requested_item#>>'{destinationPlaceSnapshot,coordinateSystem}','wgs84'),
      requested_item#>>'{destinationPlaceSnapshot,localityName}',requested_item#>>'{destinationPlaceSnapshot,localityKind}',
      requested_item#>>'{destinationPlaceSnapshot,countryCode}',requested_item#>>'{destinationPlaceSnapshot,administrativeAreaName}',
      requested_item#>>'{destinationPlaceSnapshot,localitySource}');
  ELSE destination_id:=nullif(requested_item->>'destinationPlaceId','')::uuid; END IF;
  IF requested_item ? 'locationPlaceSnapshot' AND requested_item->'locationPlaceSnapshot'<>'null'::jsonb THEN
    location_id:=public.upsert_place_snapshot_v3(target_trip_id,requested_item#>>'{locationPlaceSnapshot,provider}',
      requested_item#>>'{locationPlaceSnapshot,providerPlaceId}',requested_item#>>'{locationPlaceSnapshot,displayName}',
      coalesce(requested_item#>>'{locationPlaceSnapshot,formattedAddress}',''),
      (requested_item#>>'{locationPlaceSnapshot,latitude}')::double precision,
      (requested_item#>>'{locationPlaceSnapshot,longitude}')::double precision,
      coalesce(requested_item#>>'{locationPlaceSnapshot,coordinateSystem}','wgs84'),
      requested_item#>>'{locationPlaceSnapshot,localityName}',requested_item#>>'{locationPlaceSnapshot,localityKind}',
      requested_item#>>'{locationPlaceSnapshot,countryCode}',requested_item#>>'{locationPlaceSnapshot,administrativeAreaName}',
      requested_item#>>'{locationPlaceSnapshot,localitySource}');
  ELSE location_id:=nullif(requested_item->>'locationPlaceId','')::uuid; END IF;
  INSERT INTO public.research_items(id,trip_id,category,title,source_url,note,total_price_amount,currency,
    start_date,end_date,start_time,end_time,day_id,itinerary_item_id,journey_type,segments,links,
    adult_count,child_count,room_count,origin_text,destination_text,location_text,
    origin_place_id,destination_place_id,location_place_id,version,flight_variant_id,flight_details,archived)
  VALUES(next_id,target_trip_id,requested_item->>'category',nullif(requested_item->>'title',''),
    nullif(requested_item->>'sourceUrl',''),nullif(requested_item->>'note',''),
    nullif(requested_item->>'totalPriceAmount','')::numeric,nullif(requested_item->>'currency',''),
    nullif(requested_item->>'startDate','')::date,nullif(requested_item->>'endDate','')::date,
    nullif(requested_item->>'startTime','')::time,nullif(requested_item->>'endTime','')::time,
    nullif(requested_item->>'dayId','')::uuid,nullif(requested_item->>'itemId','')::uuid,
    nullif(requested_item->>'journeyType',''),coalesce(requested_item->'segments','[]'::jsonb),
    coalesce(requested_item->'links','[]'::jsonb),nullif(requested_item->>'adultCount','')::integer,
    nullif(requested_item->>'childCount','')::integer,nullif(requested_item->>'roomCount','')::integer,
    nullif(requested_item->>'originText',''),nullif(requested_item->>'destinationText',''),
    nullif(requested_item->>'locationText',''),origin_id,destination_id,location_id,1,
    CASE WHEN expected_version IS NULL THEN (requested_item->>'flightVariantId')::uuid ELSE previous.flight_variant_id END,
    coalesce(requested_item->'flightDetails',previous.flight_details,'{}'::jsonb),
    coalesce((requested_item->>'archived')::boolean,previous.archived,false))
  ON CONFLICT(id) DO UPDATE SET category=excluded.category,title=excluded.title,source_url=excluded.source_url,
    note=excluded.note,total_price_amount=excluded.total_price_amount,currency=excluded.currency,
    start_date=excluded.start_date,end_date=excluded.end_date,start_time=excluded.start_time,
    end_time=excluded.end_time,day_id=excluded.day_id,itinerary_item_id=excluded.itinerary_item_id,
    journey_type=excluded.journey_type,segments=excluded.segments,links=excluded.links,
    adult_count=excluded.adult_count,child_count=excluded.child_count,room_count=excluded.room_count,
    origin_text=excluded.origin_text,destination_text=excluded.destination_text,location_text=excluded.location_text,
    origin_place_id=excluded.origin_place_id,destination_place_id=excluded.destination_place_id,
    location_place_id=excluded.location_place_id,
    flight_details=excluded.flight_details,archived=excluded.archived
  WHERE public.research_items.version=expected_version AND public.research_items.trip_id=target_trip_id RETURNING * INTO next_row;
  IF next_row.id IS NULL THEN RAISE EXCEPTION 'APP_CONFLICT' USING errcode='40001'; END IF;
  changes:=app_private.safe_jsonb_diff(
    coalesce(to_jsonb(previous),'{}'::jsonb)-ARRAY['updated_at','version'],
    to_jsonb(next_row)-ARRAY['updated_at','version']);
  IF changes='{}'::jsonb THEN
    result:=to_jsonb(next_row); RETURN app_private.complete_trip_operation(target_trip_id,target_operation_id,result); END IF;
  IF expected_version IS NOT NULL THEN UPDATE public.research_items SET version=version+1
    WHERE id=next_id RETURNING * INTO next_row; END IF;
  PERFORM app_private.append_trip_history_v2(target_trip_id,target_operation_id,
    CASE WHEN expected_version IS NULL THEN 'research_item.create' ELSE 'research_item.save' END,
    'research_item',next_id,CASE WHEN expected_version IS NULL THEN 'research_item.created'
      ELSE 'research_item.updated' END,changes);
  result:=to_jsonb(next_row);
  RETURN app_private.complete_trip_operation(target_trip_id,target_operation_id,result);
END $$;

-- Generated fail-closed function ACLs. Review rpc-allowlist.json before granting a browser role.
REVOKE EXECUTE ON FUNCTION app_private.retire_variant_flight() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.save_research_item_v2(uuid,uuid,bigint,jsonb,uuid) FROM PUBLIC, anon, authenticated;

COMMIT;
