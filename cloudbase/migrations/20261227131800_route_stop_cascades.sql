-- Generated CloudBase migration from database/shared/migrations/20261227131800_route_stop_cascades.sql.

-- Edit the shared source and the minimal provider overlay, then rebuild.

BEGIN;

-- Direct removal invalidates adjacent route legs. During a cascading delete
-- the route itself is going away. Updating it then would bump the content
-- version of a day whose parent has already disappeared.
CREATE OR REPLACE FUNCTION app_private.invalidate_place_routes_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_TABLE_NAME = 'places' THEN
    PERFORM app_private.invalidate_stop_routes(ARRAY(
      SELECT id FROM public.itinerary_items WHERE trip_id = NEW.trip_id AND place_id = NEW.id
    ));
  ELSIF EXISTS (
    SELECT FROM public.trip_days d
    JOIN public.route_variants v ON v.id = d.variant_id
    JOIN public.trips t ON t.id = v.trip_id
    WHERE d.id = OLD.day_id AND v.id = OLD.variant_id AND t.id = OLD.trip_id
  ) THEN
    PERFORM app_private.invalidate_stop_routes(ARRAY[OLD.id]);
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION app_private.invalidate_place_routes_trigger() FROM PUBLIC, anon, authenticated;

-- Generated fail-closed function ACLs. Review rpc-allowlist.json before granting a browser role.
REVOKE EXECUTE ON FUNCTION app_private.invalidate_place_routes_trigger() FROM PUBLIC, anon, authenticated;

COMMIT;
