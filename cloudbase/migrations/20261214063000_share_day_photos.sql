-- Generated CloudBase migration from database/shared/migrations/20261214063000_share_day_photos.sql.

-- Edit the shared source and the minimal provider overlay, then rebuild.

BEGIN;

-- The stable day UUID belongs only to the editor. Public readers receive only
-- an already visible image reference, scoped to the original day and link.
ALTER TABLE public.public_itinerary_links
  ADD COLUMN day_photos jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(day_photos) = 'object');

CREATE OR REPLACE FUNCTION app_private.visible_day_photos(
  target_variant_id uuid, choices jsonb, show_attachments boolean, show_notes boolean
) RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN NOT show_attachments OR choices = '{}'::jsonb THEN '{}'::jsonb ELSE (
    SELECT coalesce(jsonb_object_agg(item.day_id::text, link.public_ref), '{}'::jsonb)
    FROM public.itinerary_items item
    JOIN public.asset_links link ON link.itinerary_item_id = item.id AND link.trip_id = item.trip_id
    JOIN public.assets asset ON asset.id = link.asset_id
    WHERE item.variant_id = target_variant_id
      AND choices ->> item.day_id::text = link.public_ref
      AND (item.type <> 'note' OR show_notes)
      AND link.include_in_share AND link.draft_session_id IS NULL
      AND asset.status = 'ready' AND asset.media_kind = 'image'
  ) END;
$$;
REVOKE ALL ON FUNCTION app_private.visible_day_photos(uuid,jsonb,boolean,boolean)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.public_share_page_owner_json_v2(
  managed_link public.public_itinerary_links
) RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT public.public_share_page_owner_json(managed_link)
    || jsonb_build_object('showAttachments', managed_link.show_attachments)
    || CASE WHEN managed_link.day_photos = '{}'::jsonb THEN '{}'::jsonb
      ELSE jsonb_build_object('dayPhotos', app_private.visible_day_photos(
        managed_link.variant_id, managed_link.day_photos, managed_link.show_attachments,
        managed_link.show_notes
      )) END;
$$;

-- Extend only the final, filtered day projection. Never forward the owner map
-- or construct an asset URL independently of the attachment access policy.
DO $migration$
DECLARE
  original text := pg_get_functiondef('public.get_public_share_page_v3(uuid)'::regprocedure);
  anchor text := '  return jsonb_set(base_projection, ''{days}'', days_projection, false);';
BEGIN
  IF strpos(original, anchor) = 0 THEN RAISE EXCEPTION 'Unexpected public day reader'; END IF;
  EXECUTE replace(original, anchor, $body$  IF shared.day_photos <> '{}'::jsonb THEN
    WITH chosen AS (
      SELECT encode(extensions.digest(shared.id::text || ':day:' || choice.key, 'sha256'), 'hex') AS ref,
             choice.value AS photo
      FROM jsonb_each_text(shared.day_photos) choice
    )
    SELECT jsonb_agg(
      CASE WHEN chosen.photo IS NOT NULL AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(d.value -> 'items') i
        CROSS JOIN LATERAL jsonb_array_elements(i -> 'media') a
        WHERE a ->> 'source' = 'attachment' AND a ->> 'kind' = 'image'
          AND a ->> 'id' = chosen.photo AND (shared.show_notes OR i ->> 'type' <> 'note')
      ) THEN d.value || jsonb_build_object('dayPhotoRef', chosen.photo)
      ELSE d.value END ORDER BY d.position
    ) INTO days_projection
    FROM jsonb_array_elements(days_projection) WITH ORDINALITY d(value, position)
    LEFT JOIN chosen ON chosen.ref = d.value ->> 'ref';
    days_projection := coalesce(days_projection, '[]'::jsonb);
  END IF;

$body$ || anchor);
END;
$migration$;

-- Keep v4 for existing clients. Include the new choice in the same v5 version
-- check, operation fingerprint, history diff and atomic publish transaction.
CREATE OR REPLACE FUNCTION public.create_share_page_v5(
  target_variant_id uuid,
  expected_variant_version bigint,
  target_operation_id uuid,
  requested_day_photos jsonb,
  requested_default_view public.public_itinerary_view DEFAULT 'overview',
  requested_show_times boolean DEFAULT true,
  requested_show_map_routes boolean DEFAULT true,
  requested_allow_route_explore boolean DEFAULT true,
  requested_show_addresses boolean DEFAULT true,
  requested_show_notes boolean DEFAULT true,
  requested_show_quick_action_links boolean DEFAULT true,
  requested_show_place_photos boolean DEFAULT true,
  requested_share_title text DEFAULT NULL,
  requested_share_description text DEFAULT NULL,
  requested_template_id text DEFAULT 'neon',
  requested_template_version integer DEFAULT 1,
  requested_allow_long_image_download boolean DEFAULT true,
  requested_long_image_qr_destination text DEFAULT 'current_share_page',
  requested_long_image_qr_share_page_id uuid DEFAULT NULL,
  requested_long_image_start_day_number integer DEFAULT NULL,
  requested_long_image_end_day_number integer DEFAULT NULL,
  requested_show_attachments boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  target_trip_id uuid;
  day_count integer;
  owner_id public.trips.owner_id%TYPE;
  variant_version bigint;
  operation_state jsonb;
  managed public.public_itinerary_links%ROWTYPE;
  settings jsonb;
  projection jsonb;
  result jsonb;
BEGIN
  SELECT variant.trip_id, variant.version, trip.day_count, trip.owner_id
  INTO target_trip_id, variant_version, day_count, owner_id
  FROM public.route_variants variant
  JOIN public.trips trip ON trip.id = variant.trip_id
  WHERE variant.id = target_variant_id
  FOR UPDATE OF variant;
  IF target_trip_id IS NULL OR NOT public.can_edit_trip(target_trip_id) THEN
    RAISE EXCEPTION 'TRIP_EDIT_ACCESS_REQUIRED' USING errcode = '42501';
  END IF;

  settings := jsonb_build_object(
    'dayPhotos', requested_day_photos,
    'defaultView', requested_default_view,
    'showTimes', requested_show_times,
    'showMapRoutes', requested_show_map_routes,
    'allowRouteExplore', requested_allow_route_explore,
    'showAddresses', requested_show_addresses,
    'showNotes', requested_show_notes,
    'showQuickActionLinks', requested_show_quick_action_links,
    'showPlacePhotos', requested_show_place_photos,
    'showAttachments', requested_show_attachments,
    'shareTitle', nullif(btrim(requested_share_title), ''),
    'shareDescription', nullif(btrim(requested_share_description), ''),
    'templateId', requested_template_id,
    'templateVersion', requested_template_version,
    'allowLongImageDownload', requested_allow_long_image_download,
    'longImageQrDestination', requested_long_image_qr_destination,
    'longImageQrSharePageId', CASE WHEN requested_long_image_qr_destination = 'share_page'
      THEN requested_long_image_qr_share_page_id ELSE NULL END,
    'longImageStartDayNumber', requested_long_image_start_day_number,
    'longImageEndDayNumber', requested_long_image_end_day_number
  );
  operation_state := app_private.begin_trip_operation(
    target_trip_id,
    target_operation_id,
    'share_page.create',
    'share_page',
    NULL,
    settings || jsonb_build_object(
      'variantId', target_variant_id,
      'expectedVariantVersion', expected_variant_version
    )
  );
  IF (operation_state ->> 'replayed')::boolean THEN
    RETURN operation_state -> 'result';
  END IF;
  IF variant_version IS DISTINCT FROM expected_variant_version THEN
    PERFORM app_private.raise_app_conflict('APP_CONFLICT', 'route_variant');
  END IF;

  IF requested_day_photos IS NULL OR requested_day_photos IS DISTINCT FROM
    app_private.visible_day_photos(target_variant_id, requested_day_photos,
      requested_show_attachments, requested_show_notes) THEN
    RAISE EXCEPTION 'PUBLIC_DAY_PHOTO_UNAVAILABLE' USING errcode = '22023';
  END IF;
  PERFORM app_private.validate_share_settings(
    target_trip_id,
    day_count,
    requested_template_id,
    requested_template_version,
    requested_long_image_qr_destination,
    requested_long_image_qr_share_page_id,
    requested_long_image_start_day_number,
    requested_long_image_end_day_number
  );
  INSERT INTO public.public_itinerary_links(
    day_photos, trip_id, variant_id, created_by, default_view, show_times, show_map_routes,
    allow_route_explore, show_addresses, show_notes, show_quick_action_links,
    show_place_photos, show_attachments, share_title, share_description, template_id,
    template_version, allow_long_image_download, long_image_qr_destination,
    long_image_qr_share_page_id, long_image_start_day_number, long_image_end_day_number
  ) VALUES (
    requested_day_photos, target_trip_id, target_variant_id, owner_id, requested_default_view,
    requested_show_times, requested_show_map_routes, requested_allow_route_explore,
    requested_show_addresses, requested_show_notes, requested_show_quick_action_links,
    requested_show_place_photos, requested_show_attachments,
    nullif(btrim(requested_share_title), ''),
    nullif(btrim(requested_share_description), ''), requested_template_id,
    requested_template_version, requested_allow_long_image_download,
    requested_long_image_qr_destination,
    CASE WHEN requested_long_image_qr_destination = 'share_page'
      THEN requested_long_image_qr_share_page_id ELSE NULL END,
    requested_long_image_start_day_number, requested_long_image_end_day_number
  ) RETURNING * INTO managed;

  projection := public.get_public_itinerary_v4(managed.public_token);
  IF NOT projection @> '{"available":true}'::jsonb THEN
    RAISE EXCEPTION 'PUBLIC_SHARE_PAGE_SNAPSHOT_FAILED' USING errcode = 'P0001';
  END IF;
  UPDATE public.public_itinerary_links
  SET published_snapshot = projection,
    snapshot_hash = encode(extensions.digest(projection::text, 'sha256'), 'hex'),
    published_at = now()
  WHERE id = managed.id
  RETURNING * INTO managed;

  PERFORM app_private.append_trip_history_v2(
    target_trip_id,
    target_operation_id,
    'share_page.create',
    'share_page',
    managed.id,
    'share_page.created',
    app_private.safe_jsonb_diff('{}'::jsonb, settings)
  );
  result := public.public_share_page_owner_json_v2(managed)
    || jsonb_build_object('version', managed.version, 'variantVersion', variant_version);
  RETURN app_private.complete_trip_operation(target_trip_id, target_operation_id, result);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.create_share_page_v5(uuid,bigint,uuid,jsonb,public.public_itinerary_view,boolean,boolean,boolean,boolean,boolean,boolean,boolean,text,text,text,integer,boolean,text,uuid,integer,integer,boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_share_page_v5(uuid,bigint,uuid,jsonb,public.public_itinerary_view,boolean,boolean,boolean,boolean,boolean,boolean,boolean,text,text,text,integer,boolean,text,uuid,integer,integer,boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.update_share_page_v5(
  target_share_page_id uuid,
  expected_version bigint,
  target_operation_id uuid,
  requested_day_photos jsonb,
  requested_default_view public.public_itinerary_view,
  requested_show_times boolean,
  requested_show_map_routes boolean,
  requested_allow_route_explore boolean,
  requested_show_addresses boolean,
  requested_show_notes boolean,
  requested_show_quick_action_links boolean,
  requested_show_place_photos boolean,
  requested_share_title text,
  requested_share_description text,
  requested_template_id text,
  requested_template_version integer,
  requested_allow_long_image_download boolean,
  requested_long_image_qr_destination text,
  requested_long_image_qr_share_page_id uuid DEFAULT NULL,
  requested_long_image_start_day_number integer DEFAULT NULL,
  requested_long_image_end_day_number integer DEFAULT NULL,
  requested_show_attachments boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  managed public.public_itinerary_links%ROWTYPE; day_count integer;
  previous jsonb; desired jsonb; changes jsonb; operation_state jsonb;
  projection jsonb; result jsonb;
BEGIN
  PERFORM trip.id FROM public.trips trip
  JOIN public.public_itinerary_links link ON link.trip_id = trip.id
  WHERE link.id = target_share_page_id FOR UPDATE OF trip;
  SELECT * INTO managed FROM public.public_itinerary_links link
  WHERE link.id=target_share_page_id AND link.revoked_at IS NULL FOR UPDATE;
  IF managed.id IS NULL OR NOT public.can_edit_trip(managed.trip_id) THEN
    RAISE EXCEPTION 'TRIP_EDIT_ACCESS_REQUIRED' USING errcode = '42501'; END IF;
  SELECT trip.day_count INTO day_count FROM public.trips trip WHERE trip.id=managed.trip_id;
  previous := app_private.share_settings_json(managed)
    || jsonb_build_object('dayPhotos', managed.day_photos);
  desired := jsonb_build_object(
    'dayPhotos', requested_day_photos,
    'defaultView',requested_default_view,'showTimes',requested_show_times,
    'showMapRoutes',requested_show_map_routes,'allowRouteExplore',requested_allow_route_explore,
    'showAddresses',requested_show_addresses,'showNotes',requested_show_notes,
    'showQuickActionLinks',requested_show_quick_action_links,
    'showPlacePhotos',requested_show_place_photos,'showAttachments',requested_show_attachments,
    'shareTitle',nullif(btrim(requested_share_title),''),
    'shareDescription',nullif(btrim(requested_share_description),''),
    'templateId',requested_template_id,'templateVersion',requested_template_version,
    'allowLongImageDownload',requested_allow_long_image_download,
    'longImageQrDestination',requested_long_image_qr_destination,
    'longImageQrSharePageId',CASE WHEN requested_long_image_qr_destination='share_page'
      THEN requested_long_image_qr_share_page_id ELSE NULL END,
    'longImageStartDayNumber',requested_long_image_start_day_number,
    'longImageEndDayNumber',requested_long_image_end_day_number);
  operation_state := app_private.begin_trip_operation(managed.trip_id,target_operation_id,
    'share_page.save','share_page',managed.id,
    desired || jsonb_build_object('expectedVersion',expected_version));
  IF (operation_state ->> 'replayed')::boolean THEN RETURN operation_state -> 'result'; END IF;
  IF managed.version IS DISTINCT FROM expected_version THEN
    PERFORM app_private.raise_app_conflict('APP_CONFLICT', 'share_page'); END IF;
  IF requested_day_photos IS NULL OR requested_day_photos IS DISTINCT FROM
    app_private.visible_day_photos(managed.variant_id, requested_day_photos,
      requested_show_attachments, requested_show_notes) THEN
    RAISE EXCEPTION 'PUBLIC_DAY_PHOTO_UNAVAILABLE' USING errcode = '22023';
  END IF;
  PERFORM app_private.validate_share_settings(managed.trip_id,day_count,requested_template_id,
    requested_template_version,requested_long_image_qr_destination,
    requested_long_image_qr_share_page_id,requested_long_image_start_day_number,
    requested_long_image_end_day_number);
  changes := app_private.safe_jsonb_diff(previous,desired);
  IF changes='{}'::jsonb THEN
    result := public.public_share_page_owner_json_v2(managed)
      || jsonb_build_object('version',managed.version);
    RETURN app_private.complete_trip_operation(managed.trip_id,target_operation_id,result);
  END IF;
  UPDATE public.public_itinerary_links SET day_photos=requested_day_photos, default_view=requested_default_view,
    show_times=requested_show_times,show_map_routes=requested_show_map_routes,
    allow_route_explore=requested_allow_route_explore,show_addresses=requested_show_addresses,
    show_notes=requested_show_notes,show_quick_action_links=requested_show_quick_action_links,
    show_place_photos=requested_show_place_photos,show_attachments=requested_show_attachments,
    share_title=nullif(btrim(requested_share_title),''),
    share_description=nullif(btrim(requested_share_description),''),template_id=requested_template_id,
    template_version=requested_template_version,
    allow_long_image_download=requested_allow_long_image_download,
    long_image_qr_destination=requested_long_image_qr_destination,
    long_image_qr_share_page_id=CASE WHEN requested_long_image_qr_destination='share_page'
      THEN requested_long_image_qr_share_page_id ELSE NULL END,
    long_image_start_day_number=requested_long_image_start_day_number,
    long_image_end_day_number=requested_long_image_end_day_number,version=version+1
  WHERE id=managed.id AND version=expected_version RETURNING * INTO managed;
  IF NOT FOUND THEN PERFORM app_private.raise_app_conflict('APP_CONFLICT', NULL); END IF;
  projection := public.get_public_itinerary_v4(managed.public_token);
  IF NOT projection @> '{"available":true}'::jsonb THEN
    RAISE EXCEPTION 'PUBLIC_SHARE_PAGE_SNAPSHOT_FAILED' USING errcode='P0001'; END IF;
  UPDATE public.public_itinerary_links SET published_snapshot=projection,
    snapshot_hash=encode(extensions.digest(projection::text,'sha256'),'hex'),published_at=now()
  WHERE id=managed.id RETURNING * INTO managed;
  PERFORM app_private.append_trip_history_v2(managed.trip_id,target_operation_id,
    'share_page.save','share_page',managed.id,'share_page.updated',changes);
  result := public.public_share_page_owner_json_v2(managed)
    || jsonb_build_object('version',managed.version);
  RETURN app_private.complete_trip_operation(managed.trip_id,target_operation_id,result);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.update_share_page_v5(uuid,bigint,uuid,jsonb,public.public_itinerary_view,boolean,boolean,boolean,boolean,boolean,boolean,boolean,text,text,text,integer,boolean,text,uuid,integer,integer,boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_share_page_v5(uuid,bigint,uuid,jsonb,public.public_itinerary_view,boolean,boolean,boolean,boolean,boolean,boolean,boolean,text,text,text,integer,boolean,text,uuid,integer,integer,boolean) TO authenticated;

-- Generated fail-closed function ACLs. Review rpc-allowlist.json before granting a browser role.
REVOKE EXECUTE ON FUNCTION app_private.visible_day_photos(uuid,jsonb,boolean,boolean) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.create_share_page_v5(uuid,bigint,uuid,jsonb,public_itinerary_view,boolean,boolean,boolean,boolean,boolean,boolean,boolean,text,text,text,integer,boolean,text,uuid,integer,integer,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_share_page_v5(uuid,bigint,uuid,jsonb,public_itinerary_view,boolean,boolean,boolean,boolean,boolean,boolean,boolean,text,text,text,integer,boolean,text,uuid,integer,integer,boolean) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.public_share_page_owner_json_v2(public_itinerary_links) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.update_share_page_v5(uuid,bigint,uuid,jsonb,public_itinerary_view,boolean,boolean,boolean,boolean,boolean,boolean,boolean,text,text,text,integer,boolean,text,uuid,integer,integer,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_share_page_v5(uuid,bigint,uuid,jsonb,public_itinerary_view,boolean,boolean,boolean,boolean,boolean,boolean,boolean,text,text,text,integer,boolean,text,uuid,integer,integer,boolean) TO authenticated;

COMMIT;
