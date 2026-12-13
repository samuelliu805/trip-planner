-- Generated CloudBase migration from database/shared/migrations/20261213085500_live_published_plans.sql.

-- Edit the shared source and the minimal provider overlay, then rebuild.

BEGIN;

-- Preserve the published snapshot reader (v1), image exports, revocation check
-- and attachment filter. Only the interactive v3 page should follow its Plan,
-- including writes after complete_trip_operation (e.g. deferred journey stops).
DO $migration$
DECLARE
  definition text;
  anchor text;
BEGIN
  definition := pg_get_functiondef('public.get_public_share_page_v3(uuid)'::regprocedure);
  anchor := '  base_projection := jsonb_set(';
  IF strpos(definition, anchor) = 0 THEN RAISE EXCEPTION 'Unexpected published page reader'; END IF;
  EXECUTE replace(definition, anchor, $body$  IF shared.trip_id IS NOT NULL AND shared.variant_id IS NOT NULL THEN
    -- Same token-scoped, privacy-filtered projection as publishing.
    base_projection := public.get_public_itinerary_v4(shared_token);
    IF NOT coalesce((base_projection ->> 'available')::boolean, false) THEN
      RETURN jsonb_build_object('available', false);
    END IF;
  END IF;

$body$ || anchor);

  -- A saved city provider ID still requires a matching published day, city
  -- label and photo permission. A live read alone must never grant that consent.
  definition := pg_get_functiondef('public.get_public_city_photo_sources_v1(uuid)'::regprocedure);
  anchor := 'projection := public.get_public_share_page_v3(shared_token);';
  IF strpos(definition, anchor) = 0 THEN RAISE EXCEPTION 'Unexpected city photo reader'; END IF;
  EXECUTE replace(definition, anchor, 'projection := public.get_public_share_page_v1(shared_token);');
END;
$migration$;

COMMIT;
