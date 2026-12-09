-- Generated CloudBase migration from database/shared/migrations/20261209014606_journey_endpoint_order.sql.

-- Edit the shared source and the minimal provider overlay, then rebuild.

BEGIN;

-- Preserve historical parent/role keys and row IDs for saved routes and shared Plans.
CREATE OR REPLACE FUNCTION app_private.sync_flight_endpoint_stops(target_parent_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  parent_item public.itinerary_items%ROWTYPE;
  source_idea public.research_items%ROWTYPE;
  endpoint_role text;
  name_key text;
  snapshot_key text;
  segment jsonb;
  mode text;
  sibling_order integer;
  manual_order jsonb;
  uuid_hash bytea;
  endpoint_name text;
  endpoint_snapshot jsonb;
  endpoint_place_id uuid;
  endpoint_time time;
  endpoint_date text;
  endpoint_id uuid;
  endpoint_details jsonb;
  journey_segments jsonb;
  first_segment jsonb;
  last_segment jsonb;
BEGIN
  SELECT * INTO parent_item FROM public.itinerary_items WHERE id = target_parent_id;
  mode := CASE WHEN parent_item.type = 'transport' THEN parent_item.details ->> 'mode'
    ELSE parent_item.type::text END;
  IF coalesce(mode, '') NOT IN ('flight', 'train') THEN
    DELETE FROM public.itinerary_items
    WHERE details ->> 'flightEndpointParentId' = target_parent_id::text;
    RETURN;
  END IF;

  IF nullif(parent_item.details ->> 'ideaResearchItemId', '') IS NOT NULL THEN
    SELECT * INTO source_idea FROM public.research_items
    WHERE id::text = parent_item.details ->> 'ideaResearchItemId'
      AND trip_id = parent_item.trip_id;
  END IF;

  journey_segments := parent_item.details -> 'ideaSegments';
  IF jsonb_typeof(journey_segments) = 'array' AND jsonb_array_length(journey_segments) > 0 THEN
    first_segment := journey_segments -> 0;
    last_segment := journey_segments -> (jsonb_array_length(journey_segments) - 1);
  END IF;

  FOREACH endpoint_role IN ARRAY ARRAY['departure', 'arrival'] LOOP
    name_key := CASE endpoint_role WHEN 'departure' THEN 'origin' ELSE 'destination' END;
    snapshot_key := name_key || 'Place';
    segment := CASE endpoint_role WHEN 'departure' THEN first_segment ELSE last_segment END;
    endpoint_name := nullif(btrim(parent_item.details ->> name_key), '');
    endpoint_snapshot := nullif(parent_item.details -> snapshot_key, 'null'::jsonb);
    -- Only older records lack a snapshot field. An explicit null clears the old place.
    IF NOT (parent_item.details ? snapshot_key) AND
      (endpoint_name = segment ->> name_key OR NOT (parent_item.details ? name_key)) THEN
      endpoint_snapshot := nullif(segment -> snapshot_key, 'null'::jsonb);
    END IF;
    endpoint_name := coalesce(endpoint_name, nullif(endpoint_snapshot ->> 'displayName', ''));
    IF endpoint_name IS NULL THEN
      DELETE FROM public.itinerary_items WHERE trip_id = parent_item.trip_id
        AND details ->> 'flightEndpointParentId' = target_parent_id::text
        AND details ->> 'flightEndpointRole' = endpoint_role;
      CONTINUE;
    END IF;

    endpoint_place_id := NULL;
    IF endpoint_snapshot IS NOT NULL
      AND endpoint_snapshot ->> 'provider' IN ('google', 'amap')
      AND nullif(endpoint_snapshot ->> 'providerPlaceId', '') IS NOT NULL
      AND nullif(endpoint_snapshot ->> 'latitude', '') IS NOT NULL
      AND nullif(endpoint_snapshot ->> 'longitude', '') IS NOT NULL THEN
      SELECT id INTO endpoint_place_id FROM public.places
      WHERE trip_id = parent_item.trip_id
        AND source::text = endpoint_snapshot ->> 'provider'
        AND coalesce(provider_place_id, google_place_id) = endpoint_snapshot ->> 'providerPlaceId'
      LIMIT 1;
      IF endpoint_place_id IS NULL THEN
        INSERT INTO public.places (
          trip_id, source, provider_place_id, google_place_id, coordinate_system,
          display_name, formatted_address, latitude, longitude
        ) VALUES (
          parent_item.trip_id, (endpoint_snapshot ->> 'provider')::public.place_source,
          endpoint_snapshot ->> 'providerPlaceId',
          CASE WHEN endpoint_snapshot ->> 'provider' = 'google'
            THEN endpoint_snapshot ->> 'providerPlaceId' END,
          'wgs84', left(endpoint_snapshot ->> 'displayName', 300),
          left(endpoint_snapshot ->> 'formattedAddress', 500),
          (endpoint_snapshot ->> 'latitude')::double precision,
          (endpoint_snapshot ->> 'longitude')::double precision
        ) ON CONFLICT (trip_id, source, provider_place_id)
          WHERE provider_place_id IS NOT NULL
          DO UPDATE SET display_name = excluded.display_name,
            formatted_address = excluded.formatted_address,
            latitude = excluded.latitude, longitude = excluded.longitude
        RETURNING id INTO endpoint_place_id;
      END IF;
    ELSIF source_idea.id IS NOT NULL AND NOT (parent_item.details ? snapshot_key) THEN
      endpoint_place_id := CASE
        WHEN endpoint_name = source_idea.origin_text THEN source_idea.origin_place_id
        WHEN endpoint_name = source_idea.destination_text THEN source_idea.destination_place_id
        ELSE NULL END;
    END IF;

    endpoint_date := CASE endpoint_role
      WHEN 'departure' THEN parent_item.details ->> 'departureDate'
      ELSE parent_item.details ->> 'arrivalDate' END;
    IF endpoint_date IS NULL THEN
      SELECT date::text INTO endpoint_date FROM public.trip_days WHERE id = parent_item.day_id;
    END IF;
    endpoint_time := CASE
      WHEN endpoint_role = 'departure'
        AND parent_item.details ->> 'departureTime' ~ '^\d{2}:\d{2}(:\d{2})?$'
        THEN (parent_item.details ->> 'departureTime')::time
      WHEN endpoint_role = 'arrival'
        AND parent_item.details ->> 'arrivalTime' ~ '^\d{2}:\d{2}(:\d{2})?$'
        THEN (parent_item.details ->> 'arrivalTime')::time
      WHEN endpoint_role = 'departure' THEN parent_item.start_time
      ELSE parent_item.end_time END;
    endpoint_details := jsonb_strip_nulls(jsonb_build_object(
      'flightEndpointParentId', target_parent_id,
      'flightEndpointRole', endpoint_role,
      'flightEndpointDate', endpoint_date,
      'journeyEndpointMode', CASE WHEN mode = 'train' THEN mode END));
    SELECT id, details -> 'journeyEndpointManualOrder' INTO endpoint_id, manual_order
    FROM public.itinerary_items
    WHERE trip_id = parent_item.trip_id AND variant_id = parent_item.variant_id
      AND details ->> 'flightEndpointParentId' = target_parent_id::text
      AND details ->> 'flightEndpointRole' = endpoint_role
    ORDER BY created_at, id LIMIT 1;
    IF endpoint_id IS NULL THEN
      -- UUIDv5(parent UUID, role) identifies a new stop before background sync completes.
      uuid_hash := extensions.digest(uuid_send(target_parent_id) || convert_to(endpoint_role, 'UTF8'), 'sha1');
      uuid_hash := set_byte(uuid_hash, 6, (get_byte(uuid_hash, 6) & 15) | 80);
      uuid_hash := set_byte(uuid_hash, 8, (get_byte(uuid_hash, 8) & 63) | 128);
      SELECT sort_order, details -> 'journeyEndpointManualOrder' INTO sibling_order, manual_order
        FROM public.itinerary_items
        WHERE variant_id = parent_item.variant_id AND day_id = parent_item.day_id
          AND details ->> 'flightEndpointParentId' = target_parent_id::text
          AND details ->> 'flightEndpointRole' <> endpoint_role;
      IF manual_order = 'true'::jsonb THEN
        endpoint_details := endpoint_details || jsonb_build_object('journeyEndpointManualOrder', true);
      END IF;
      INSERT INTO public.itinerary_items (
        id, trip_id, variant_id, day_id, type, title, place_id, details,
        start_time, schedule_kind, sort_order
      ) VALUES (
        encode(substr(uuid_hash, 1, 16), 'hex')::uuid,
        parent_item.trip_id, parent_item.variant_id, parent_item.day_id, 'activity',
        left(endpoint_name, 200), endpoint_place_id, endpoint_details,
        endpoint_time, CASE WHEN endpoint_time IS NULL THEN 'none'
          ELSE 'exact' END::public.itinerary_schedule_kind,
        CASE WHEN endpoint_role = 'departure' THEN least(parent_item.sort_order - 1, sibling_order - 1)
          ELSE greatest(parent_item.sort_order + 1, sibling_order + 1) END
      );
    ELSE
      IF manual_order = 'true'::jsonb THEN
        endpoint_details := endpoint_details || jsonb_build_object('journeyEndpointManualOrder', true);
      END IF;
      UPDATE public.itinerary_items SET
        day_id = parent_item.day_id, title = left(endpoint_name, 200),
        place_id = endpoint_place_id, details = endpoint_details,
        start_time = endpoint_time,
        schedule_kind = CASE WHEN endpoint_time IS NULL THEN 'none'
          ELSE 'exact' END::public.itinerary_schedule_kind
      WHERE id = endpoint_id AND (
        day_id, title, place_id, details, start_time, schedule_kind
      ) IS DISTINCT FROM (
        parent_item.day_id, left(endpoint_name, 200), endpoint_place_id,
        endpoint_details, endpoint_time,
        CASE WHEN endpoint_time IS NULL THEN 'none'
          ELSE 'exact' END::public.itinerary_schedule_kind
      );
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.guard_flight_endpoint_parent()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE current_endpoint public.itinerary_items%ROWTYPE;
BEGIN
  SELECT * INTO current_endpoint FROM public.itinerary_items WHERE id = NEW.id;
  IF current_endpoint.id IS NULL
    OR NOT (current_endpoint.details ? 'flightEndpointParentId') THEN RETURN NULL; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.itinerary_items parent
    WHERE parent.id = (current_endpoint.details ->> 'flightEndpointParentId')::uuid
      AND parent.trip_id = current_endpoint.trip_id
      AND parent.variant_id = current_endpoint.variant_id
      AND parent.day_id = current_endpoint.day_id
      AND (parent.type IN ('flight', 'train') OR
        (parent.type = 'transport' AND parent.details ->> 'mode' IN ('flight', 'train')))
  ) THEN
    DELETE FROM public.itinerary_items WHERE id = current_endpoint.id;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app_private.guard_flight_endpoint_parent()
  FROM PUBLIC, anon, authenticated;

-- Extend the existing authorized reorder transaction and public projection in place.
DO $migration$
DECLARE
  definition text;
  anchor text;
BEGIN
  definition := pg_get_functiondef('public.reorder_itinerary_items_v2(uuid,uuid,uuid[],bigint,uuid)'::regprocedure);
  anchor := '  IF previous_order IS NOT DISTINCT FROM ordered_item_ids THEN';
  IF strpos(definition, anchor) = 0 THEN RAISE EXCEPTION 'Unexpected reorder definition'; END IF;
  definition := replace(definition, anchor, $body$  IF previous_order IS NOT DISTINCT FROM ordered_item_ids
    AND NOT EXISTS (SELECT FROM public.itinerary_items WHERE day_id = target_day_id
      AND details ? 'flightEndpointParentId' AND NOT (details @> '{"journeyEndpointManualOrder":true}'::jsonb))
    THEN$body$);
  anchor := '  UPDATE public.itinerary_items item SET sort_order=position.ordinality-1';
  IF strpos(definition, anchor) = 0 THEN RAISE EXCEPTION 'Unexpected order update'; END IF;
  EXECUTE replace(definition, anchor, $body$  UPDATE public.itinerary_items SET
    details = details || '{"journeyEndpointManualOrder":true}'::jsonb
    WHERE day_id = target_day_id AND details ? 'flightEndpointParentId'
      AND NOT (details @> '{"journeyEndpointManualOrder":true}'::jsonb);
$body$ || anchor);
  definition := pg_get_functiondef('public.get_public_itinerary_v4(uuid)'::regprocedure);
  anchor := $key$'role', source_item.details ->> 'flightEndpointRole'$key$;
  IF strpos(definition, anchor) = 0 THEN RAISE EXCEPTION 'Unexpected public endpoint projection'; END IF;
  EXECUTE replace(definition, anchor, $body$'mode', source_item.details ->> 'journeyEndpointMode',
            'manualOrder', source_item.details -> 'journeyEndpointManualOrder',
            $body$ || anchor);
END;
$migration$;

DO $$ DECLARE journey_id uuid; BEGIN
  FOR journey_id IN SELECT id FROM public.itinerary_items
    WHERE type IN ('flight', 'train') OR (type = 'transport' AND details ->> 'mode' IN ('flight', 'train'))
  LOOP
    PERFORM app_private.sync_flight_endpoint_stops(journey_id);
  END LOOP;
END $$;

-- Generated fail-closed function ACLs. Review rpc-allowlist.json before granting a browser role.
REVOKE EXECUTE ON FUNCTION app_private.guard_flight_endpoint_parent() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION app_private.sync_flight_endpoint_stops(uuid) FROM PUBLIC, anon, authenticated;

COMMIT;
