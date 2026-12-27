-- Generated CloudBase migration from database/shared/migrations/20261227114500_transport_route_stops.sql.

-- Edit the shared source and the minimal provider overlay, then rebuild.

BEGIN;

-- Reuse the existing deferred endpoint trigger, stable UUIDs, per-day versions,
-- variant remapping and departure-before-arrival constraint. Keep existing
-- flight and train projections (including their public representation) intact.
DO $migration$
DECLARE
  definition text;
  anchor text;
BEGIN
  definition := pg_get_functiondef('app_private.sync_flight_endpoint_stops(uuid)'::regprocedure);
  anchor := $old$  IF coalesce(mode, '') NOT IN ('flight', 'train') THEN$old$;
  IF strpos(definition, anchor) = 0 THEN RAISE EXCEPTION 'Unexpected journey mode guard'; END IF;
  definition := replace(definition, anchor, $new$  IF parent_item.type = 'transport' AND coalesce(mode, '') NOT IN ('flight', 'train') THEN
    mode := 'transport';
  END IF;
  IF coalesce(mode, '') NOT IN ('flight', 'train', 'transport') THEN$new$);
  anchor := $old$CASE WHEN mode = 'train' THEN mode END$old$;
  IF strpos(definition, anchor) = 0 THEN RAISE EXCEPTION 'Unexpected journey mode projection'; END IF;
  EXECUTE replace(definition, anchor, $new$CASE WHEN mode IN ('train', 'transport') THEN mode END$new$);

  definition := pg_get_functiondef('app_private.guard_flight_endpoint_parent()'::regprocedure);
  anchor := $old$(parent.type = 'transport' AND parent.details ->> 'mode' IN ('flight', 'train'))$old$;
  IF strpos(definition, anchor) = 0 THEN RAISE EXCEPTION 'Unexpected endpoint parent guard'; END IF;
  EXECUTE replace(definition, anchor, $new$parent.type = 'transport'$new$);

  -- Filter before publishing a snapshot, not just when drawing a public table.
  definition := pg_get_functiondef('public.get_public_itinerary_v4(uuid)'::regprocedure);
  anchor := $old$), 'hex') = item_entry.value ->> 'ref'$old$;
  IF strpos(definition, anchor) = 0 THEN RAISE EXCEPTION 'Unexpected public item join'; END IF;
  EXECUTE replace(definition, anchor, anchor || $new$
      WHERE NOT (coalesce(source_item.details ? 'flightEndpointParentId', false)
        AND coalesce(source_item.details ->> 'journeyEndpointMode', '') = 'transport')$new$);
END;
$migration$;

-- Only materialize missing derived stops. Never change the original journey,
-- its position, or the user's explicit route configuration.
DO $migration$
DECLARE journey_id uuid;
BEGIN
  FOR journey_id IN SELECT id FROM public.itinerary_items
    WHERE type = 'transport' AND coalesce(details ->> 'mode', '') NOT IN ('flight', 'train')
      AND details ?| ARRAY['origin','destination','originPlace','destinationPlace','ideaSegments']
  LOOP
    PERFORM app_private.sync_flight_endpoint_stops(journey_id);
  END LOOP;
END;
$migration$;

-- A change of location affects every occurrence of a stop, including a hotel
-- used as tomorrow's starting point. Lock in the same order as the calculation
-- RPC. A version is needed even for the first, still in-flight calculation.
CREATE FUNCTION app_private.invalidate_stop_routes(changed_ids uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  affected public.day_route_plans%ROWTYPE;
BEGIN
  IF changed_ids IS NULL THEN RETURN; END IF;
  FOR affected IN
    SELECT p.* FROM public.day_route_plans p
    WHERE p.id IN (SELECT s.plan_id FROM public.day_route_stops s WHERE s.item_id = ANY(changed_ids))
    ORDER BY p.id FOR UPDATE
  LOOP
    INSERT INTO public.day_route_calculations AS c
      (plan_id, config_signature, calculated_legs, total_distance_meters, total_duration_seconds)
    VALUES (affected.id, 'stale-place', '[]'::jsonb, 0, NULL)
    ON CONFLICT (plan_id) DO UPDATE SET
      version = c.version + 1, config_signature = 'stale-place',
      total_distance_meters = 0, total_duration_seconds = NULL,
      -- Only keep independent legs from a matching stop order. A changed
      -- order makes the previous position numbers unreliable.
      calculated_legs = coalesce((
        SELECT jsonb_agg(entry.value ORDER BY entry.ordinality)
        FROM jsonb_array_elements(c.calculated_legs) WITH ORDINALITY entry(value, ordinality)
        WHERE c.computed_at >= affected.updated_at AND NOT EXISTS (
          SELECT FROM public.day_route_stops s
          WHERE s.plan_id = affected.id AND s.item_id = ANY(changed_ids)
            AND entry.value ->> 'position' IN (s.position::text, (s.position - 1)::text)
        )
      ), '[]'::jsonb);
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION app_private.invalidate_stop_routes(uuid[]) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION app_private.invalidate_place_routes_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_TABLE_NAME = 'places' THEN
    PERFORM app_private.invalidate_stop_routes(ARRAY(
      SELECT id FROM public.itinerary_items WHERE trip_id = NEW.trip_id AND place_id = NEW.id
    ));
  ELSE
    PERFORM app_private.invalidate_stop_routes(ARRAY[OLD.id]);
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION app_private.invalidate_place_routes_trigger() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER route_stop_place_changed AFTER UPDATE OF place_id ON public.itinerary_items
  FOR EACH ROW WHEN (OLD.place_id IS DISTINCT FROM NEW.place_id)
  EXECUTE FUNCTION app_private.invalidate_place_routes_trigger();
CREATE TRIGGER route_stop_removed BEFORE DELETE ON public.itinerary_items
  FOR EACH ROW WHEN (OLD.place_id IS NOT NULL)
  EXECUTE FUNCTION app_private.invalidate_place_routes_trigger();
CREATE TRIGGER route_stop_coordinates_changed AFTER UPDATE OF latitude, longitude ON public.places
  FOR EACH ROW WHEN (OLD.latitude IS DISTINCT FROM NEW.latitude OR OLD.longitude IS DISTINCT FROM NEW.longitude)
  EXECUTE FUNCTION app_private.invalidate_place_routes_trigger();

-- A provider can correct the coordinates without changing its ID. Apply
-- only explicitly edited endpoint snapshots. Reordering or copying a card
-- must not restore coordinates from an older snapshot.
CREATE FUNCTION app_private.refresh_edited_endpoint_place()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  field_name text;
  snapshot jsonb;
BEGIN
  FOREACH field_name IN ARRAY ARRAY['originPlace','destinationPlace'] LOOP
    snapshot := NEW.details -> field_name;
    IF snapshot IS DISTINCT FROM OLD.details -> field_name
      AND snapshot ->> 'provider' IN ('google', 'amap')
      AND jsonb_typeof(snapshot -> 'latitude') = 'number'
      AND jsonb_typeof(snapshot -> 'longitude') = 'number'
      AND (snapshot ->> 'latitude')::double precision BETWEEN -90 AND 90
      AND (snapshot ->> 'longitude')::double precision BETWEEN -180 AND 180 THEN
      UPDATE public.places SET latitude = (snapshot ->> 'latitude')::double precision,
        longitude = (snapshot ->> 'longitude')::double precision
      WHERE trip_id = NEW.trip_id AND source::text = snapshot ->> 'provider'
        AND coalesce(provider_place_id, google_place_id) = snapshot ->> 'providerPlaceId'
        AND (latitude <> (snapshot ->> 'latitude')::double precision
          OR longitude <> (snapshot ->> 'longitude')::double precision);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app_private.refresh_edited_endpoint_place() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER journey_endpoint_coordinates_changed AFTER UPDATE OF details ON public.itinerary_items
  FOR EACH ROW WHEN (NEW.type IN ('transport','flight','train') AND OLD.details IS DISTINCT FROM NEW.details)
  EXECUTE FUNCTION app_private.refresh_edited_endpoint_place();

-- Generated fail-closed function ACLs. Review rpc-allowlist.json before granting a browser role.
REVOKE EXECUTE ON FUNCTION app_private.invalidate_place_routes_trigger() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION app_private.invalidate_stop_routes(uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION app_private.refresh_edited_endpoint_place() FROM PUBLIC, anon, authenticated;

COMMIT;
