-- Generated CloudBase migration from database/shared/migrations/20261224064200_mcp_flight_ideas.sql.

-- Edit the shared source and the minimal provider overlay, then rebuild.

BEGIN;

-- Project only comparison data and ready attachment metadata. Never sign object URLs.
CREATE FUNCTION app_private.ai_flight_json(r public.research_items, plan uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT (to_jsonb(r)-ARRAY['id','version','raw_share_text']) || jsonb_build_object(
    'idea_id',r.id,'revision',r.version::text,'variant_id',plan,
    'scope',CASE WHEN r.flight_variant_id IS NULL THEN 'trip' ELSE 'variant' END,
    'url','/trips/'||r.trip_id||'/compare/flights?variant='||plan,
    'places',coalesce((SELECT jsonb_agg(jsonb_build_object('place_id',p.id,'provider',p.source,
      'providerPlaceId',coalesce(p.provider_place_id,p.google_place_id),'displayName',p.display_name,
      'latitude',p.latitude,'longitude',p.longitude,'coordinateSystem',p.coordinate_system,
      'formattedAddress',p.formatted_address) ORDER BY p.id)
      FROM public.places p WHERE p.trip_id=r.trip_id AND p.id IN (r.origin_place_id,r.destination_place_id,r.location_place_id)),'[]'),
    'attachments',coalesce((SELECT jsonb_agg(jsonb_build_object('id',l.id,'filename',l.display_filename,
      'mime_type',a.mime_type,'size',a.byte_size,'version',l.version,'sort_order',l.sort_order)
      ORDER BY l.sort_order,l.id) FROM public.asset_links l JOIN public.assets a ON a.id=l.asset_id
      WHERE l.trip_id=r.trip_id AND l.research_item_id=r.id AND l.draft_session_id IS NULL AND a.status='ready'),'[]'))
$$;
REVOKE ALL ON FUNCTION app_private.ai_flight_json(public.research_items,uuid) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION app_private.ai_flight_change(target uuid, plan uuid, entry jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  r public.research_items%ROWTYPE; old_state jsonb; new_state jsonb; merged jsonb;
  op text:=entry->>'op'; patch jsonb; candidate uuid; payload jsonb; part jsonb; idx int;
  parts jsonb; first_leg jsonb; last_leg jsonb; outbound jsonb; returning_leg jsonb;
  allowed constant text[]:=ARRAY['title','source_url','note','total_price_amount','currency','adult_count','child_count',
    'journey_type','segments','links','origin_text','destination_text','location_text','start_date','start_time',
    'end_date','end_time','origin_place_id','destination_place_id','location_place_id','flight_details','archived','segment_patches'];
BEGIN
  IF op='create' THEN
    candidate:=gen_random_uuid();
    patch:=entry->'fields';
    merged:='{"segments":[],"links":[],"archived":false,"flight_details":{}}';
  ELSE
    candidate:=(entry->>'idea_id')::uuid;
    SELECT * INTO r FROM public.research_items WHERE trip_id=target AND id=candidate
      AND category='flight' AND (flight_variant_id IS NULL OR flight_variant_id=plan) FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'RESOURCE_FORBIDDEN' USING errcode='42501'; END IF;
    IF r.flight_variant_id IS NULL AND EXISTS(SELECT FROM public.route_variants WHERE trip_id=target AND id<>plan)
      THEN RAISE EXCEPTION 'SHARED_FLIGHT_IDEA' USING errcode='22023'; END IF;
    IF r.version::text IS DISTINCT FROM entry->>'expected_revision' THEN
      RAISE EXCEPTION 'REVISION_CONFLICT' USING errcode='PT409'; END IF;
    patch:=CASE WHEN op='archive' THEN '{"archived":true}'::jsonb ELSE entry->'patch' END;
    IF r.archived AND op<>'archive' AND patch->'archived' IS DISTINCT FROM 'false'::jsonb THEN
      RAISE EXCEPTION 'IDEA_ARCHIVED' USING errcode='22023'; END IF;
    old_state:=app_private.ai_flight_json(r,plan);
    merged:=to_jsonb(r);
  END IF;
  IF jsonb_typeof(patch) IS DISTINCT FROM 'object' OR (patch-allowed)<>'{}' THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING errcode='22023'; END IF;
  IF patch ? 'flight_details' THEN
    patch:=jsonb_set(patch,'{flight_details}',(merged->'flight_details')||(patch->'flight_details'));
  END IF;
  IF patch ? 'segment_patches' THEN
    parts:=merged->'segments';
    FOR part IN SELECT value FROM jsonb_array_elements(patch->'segment_patches') LOOP
      idx:=(part->>'index')::int;
      IF idx IS NULL OR idx<0 OR idx>=jsonb_array_length(parts) THEN
        RAISE EXCEPTION 'INVALID_INPUT' USING errcode='22023'; END IF;
      parts:=jsonb_set(parts,ARRAY[idx::text],(parts->idx)||(part->'fields'));
    END LOOP;
    patch:=(patch-'segment_patches')||jsonb_build_object('segments',parts);
  END IF;
  IF patch ? 'segments' AND patch->'segments' IS DISTINCT FROM merged->'segments' THEN
    parts:=patch->'segments';
    FOR part IN SELECT value FROM jsonb_array_elements(parts) LOOP
      IF nullif(part->>'origin','') IS NULL OR nullif(part->>'destination','') IS NULL OR
        (part->>'departureDate')::date IS NULL OR
        (part->>'arrivalDate')::date-(part->>'departureDate')::date NOT BETWEEN -1 AND 2 THEN
        RAISE EXCEPTION 'INVALID_INPUT' USING errcode='22023'; END IF;
    END LOOP;
    -- Mirror the comparison form's summary, keeping airport wall clocks local.
    first_leg:=parts->0;
    last_leg:=parts->-1;
    SELECT value INTO outbound FROM jsonb_array_elements(parts) WITH ORDINALITY
      WHERE value->>'journeyIndex'='0' ORDER BY ordinality DESC LIMIT 1;
    SELECT value INTO returning_leg FROM jsonb_array_elements(parts) WITH ORDINALITY
      WHERE value->>'journeyIndex'='1' ORDER BY ordinality LIMIT 1;
    patch:=jsonb_build_object('origin_text',first_leg->>'origin',
      'destination_text',CASE WHEN (merged||patch)->>'journey_type'='round_trip'
        THEN coalesce(outbound,first_leg)->>'destination' ELSE last_leg->>'destination' END,
      'start_date',first_leg->>'departureDate','start_time',first_leg->>'departureTime',
      'end_time',first_leg->>'arrivalTime','end_date',CASE WHEN (merged||patch)->>'journey_type'='round_trip'
        THEN coalesce(returning_leg,last_leg)->>'departureDate'
        ELSE greatest(first_leg->>'departureDate',coalesce(last_leg->>'arrivalDate',last_leg->>'departureDate')) END)
      ||patch;
  END IF;
  IF ((merged||patch)->>'total_price_amount' IS NULL) <> ((merged||patch)->>'currency' IS NULL) THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING errcode='22023'; END IF;
  -- Match PostgreSQL time serialization before testing equality.
  IF patch ? 'start_time' THEN patch:=patch||jsonb_build_object('start_time',(patch->>'start_time')::time); END IF;
  IF patch ? 'end_time' THEN patch:=patch||jsonb_build_object('end_time',(patch->>'end_time')::time); END IF;
  IF op<>'create' AND merged||patch=merged THEN
    RETURN jsonb_build_object('status','unchanged','idea_id',candidate,'before',old_state,'after',old_state);
  END IF;
  merged:=merged||patch;
  -- Only these web RPC inputs are writable. Neither itinerary references nor
  -- attachment sessions can be supplied by an MCP client.
  payload:=jsonb_build_object('category','flight','title',merged->'title','note',merged->'note',
    'flightVariantId',plan,'archived',merged->'archived','flightDetails',merged->'flight_details',
    'adultCount',merged->'adult_count','childCount',merged->'child_count','sourceUrl',merged->'source_url',
    'totalPriceAmount',merged->'total_price_amount','currency',merged->'currency','journeyType',merged->'journey_type',
    'segments',merged->'segments','links',merged->'links','dayId',r.day_id,'itemId',r.itinerary_item_id,
    'originText',merged->'origin_text','destinationText',merged->'destination_text','locationText',merged->'location_text',
    'startDate',merged->'start_date','endDate',merged->'end_date','startTime',merged->'start_time','endTime',merged->'end_time',
    'originPlaceId',merged->'origin_place_id','destinationPlaceId',merged->'destination_place_id','locationPlaceId',merged->'location_place_id');
  PERFORM public.save_research_item_v3(target,candidate,r.version,payload,gen_random_uuid(),NULL);
  SELECT app_private.ai_flight_json(i,plan) INTO new_state FROM public.research_items i WHERE i.id=candidate AND i.trip_id=target;
  RETURN jsonb_build_object('status',CASE WHEN op='create' THEN 'created' WHEN op='archive' THEN 'archived'
    WHEN r.archived THEN 'restored' ELSE 'updated' END,'idea_id',candidate,'before',old_state,'after',new_state);
END $$;
REVOKE ALL ON FUNCTION app_private.ai_flight_change(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION app_private.ai_flight_service(tool text,args jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE target uuid:=(args->>'trip_id')::uuid; plan uuid:=(args->>'variant_id')::uuid;
  rows jsonb; entry jsonb; outcome jsonb; results jsonb:='[]'; preview boolean:=(args->>'dry_run')::boolean;
  page_size int:=least(50,coalesce((args->>'limit')::int,50)); reason text;
BEGIN
  IF tool='trip_flight_idea_get' THEN
    SELECT app_private.ai_flight_json(i,plan) INTO rows FROM public.research_items i
      WHERE i.trip_id=target AND i.category='flight' AND i.id=(args->>'idea_id')::uuid
      AND (i.flight_variant_id IS NULL OR i.flight_variant_id=plan);
    IF NOT FOUND THEN RAISE EXCEPTION 'RESOURCE_FORBIDDEN' USING errcode='42501'; END IF;
    RETURN rows;
  ELSIF tool='trip_flight_idea_list' THEN
    SELECT coalesce(jsonb_agg(app_private.ai_flight_json(i,plan) ORDER BY i.id),'[]') INTO rows FROM (
      SELECT * FROM public.research_items WHERE trip_id=target AND category='flight'
        AND (flight_variant_id IS NULL OR flight_variant_id=plan)
        AND (NOT archived OR (args->>'include_archived')::boolean)
        AND (NOT args ? 'idea_ids' OR id::text IN (SELECT jsonb_array_elements_text(args->'idea_ids')))
        AND id>coalesce((args->>'cursor')::uuid,'00000000-0000-0000-0000-000000000000')
      ORDER BY id LIMIT page_size+1) i;
    RETURN jsonb_build_object('items',rows-page_size,'next_cursor',
      CASE WHEN jsonb_array_length(rows)>page_size THEN rows->(page_size-1)->>'idea_id' END);
  ELSIF tool<>'trip_flight_idea_apply_changes' THEN
    RETURN app_private.ai_flight_change(target,plan,args||jsonb_build_object('op',substr(tool,length('trip_flight_idea_')+1)));
  END IF;
  IF jsonb_array_length(args->'changes') NOT BETWEEN 1 AND 50 OR preview IS NULL OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(args->'changes') WHERE value ? 'idea_id'
      GROUP BY (value->>'idea_id')::uuid HAVING count(*)>1) THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING errcode='22023'; END IF;
  BEGIN
    FOR entry IN SELECT value FROM jsonb_array_elements(args->'changes') LOOP
      BEGIN
        outcome:=app_private.ai_flight_change(target,plan,entry);
      EXCEPTION WHEN SQLSTATE 'PT409' OR insufficient_privilege OR data_exception OR integrity_constraint_violation THEN
        reason:=CASE WHEN SQLSTATE='PT409' THEN 'REVISION_CONFLICT' WHEN SQLSTATE='42501' THEN 'RESOURCE_FORBIDDEN'
          WHEN SQLERRM IN ('IDEA_ARCHIVED','SHARED_FLIGHT_IDEA') THEN SQLERRM ELSE 'INVALID_INPUT' END;
        outcome:=jsonb_build_object('status',CASE WHEN SQLSTATE='PT409' THEN 'conflict' ELSE 'failed' END,
          'idea_id',entry->>'idea_id','error',reason);
      END;
      results:=results||jsonb_build_array(outcome);
    END LOOP;
    IF preview THEN RAISE EXCEPTION USING errcode='P0400'; END IF;
  EXCEPTION WHEN SQLSTATE 'P0400' THEN NULL; -- Roll back candidate rows, history, operations and revisions.
  END;
  RETURN jsonb_build_object('dry_run',preview,'results',results);
END $$;
REVOKE ALL ON FUNCTION app_private.ai_flight_service(text,jsonb) FROM PUBLIC,anon,authenticated;


CREATE OR REPLACE FUNCTION app_private.ai_dispatch(tool text,args jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
#variable_conflict use_variable
DECLARE actor text:=app_private.collaboration_user_id(); scopes text[]:=string_to_array(current_setting('app.ai_scopes',true),' ');
  target uuid:=(args->>'trip_id')::uuid; required_scope text; write_call boolean;
  flight boolean:=tool IN ('trip_flight_idea_list','trip_flight_idea_get','trip_flight_idea_create',
    'trip_flight_idea_update','trip_flight_idea_archive','trip_flight_idea_apply_changes');
  underlying text:=tool; fingerprint text; receipt app_private.ai_receipts%ROWTYPE;
  namespace text:=coalesce(nullif(current_setting('app.ai_connection',true),''),'web'); result jsonb;
BEGIN
  IF actor IS NULL THEN RAISE EXCEPTION 'AUTHENTICATION_REQUIRED' USING errcode='42501'; END IF;
  IF jsonb_typeof(args) IS DISTINCT FROM 'object' OR octet_length(args::text)>131072 THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING errcode='22023'; END IF;
  IF tool='change_undo' THEN
    SELECT change.trip_id,change.tool INTO target,underlying FROM app_private.ai_changes change
      WHERE id=(args->>'change_id')::uuid AND change.actor=actor;
    IF NOT FOUND THEN RAISE EXCEPTION 'RESOURCE_FORBIDDEN' USING errcode='42501'; END IF;
  END IF;
  write_call:=tool NOT IN ('account_get','trip_list','trip_get','idea_search','trip_flight_idea_list','trip_flight_idea_get','place_search','place_resolve');
  required_scope:=CASE WHEN tool IN ('place_search','place_resolve') THEN 'places:read' ELSE
    CASE WHEN underlying LIKE 'idea_%' THEN 'ideas:' ELSE 'trips:' END||CASE WHEN write_call THEN 'write' ELSE 'read' END END;
  IF tool<>'account_get' AND NOT required_scope=ANY(scopes) THEN
    RAISE EXCEPTION 'INSUFFICIENT_SCOPE' USING errcode='42501'; END IF;
  IF target IS NOT NULL AND (NOT public.can_edit_trip(target) OR
    (current_setting('app.ai_all_trips',true) IS DISTINCT FROM 'true' AND
      NOT target::text=ANY(string_to_array(current_setting('app.ai_trip_ids',true),',')))) THEN
    RAISE EXCEPTION 'RESOURCE_FORBIDDEN' USING errcode='42501'; END IF;
  IF flight THEN
    -- Full before/after receipts contain read data. Recheck before every replay.
    IF namespace='web' OR NOT 'trips:read'=ANY(scopes) THEN
      RAISE EXCEPTION 'INSUFFICIENT_SCOPE' USING errcode='42501'; END IF;
    IF target IS NULL THEN RAISE EXCEPTION 'RESOURCE_FORBIDDEN' USING errcode='42501'; END IF;
    IF write_call THEN PERFORM 1 FROM public.trips WHERE id=target FOR UPDATE; END IF;
    PERFORM 1 FROM public.route_variants WHERE trip_id=target AND id=(args->>'variant_id')::uuid FOR KEY SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'RESOURCE_FORBIDDEN' USING errcode='42501'; END IF;
  END IF;
  IF tool='itinerary_apply_changes' AND NOT 'ideas:read'=ANY(scopes) AND (
    args->'changes' @? '$[*].idea_id' OR EXISTS(SELECT 1 FROM app_private.ai_previews
      WHERE id=(args->>'preview_id')::uuid AND changes @? '$[*].idea_id')) THEN
    RAISE EXCEPTION 'INSUFFICIENT_SCOPE' USING errcode='42501'; END IF;
  IF write_call THEN
    IF char_length(coalesce(args->>'idempotency_key','')) NOT BETWEEN 8 AND 128 THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING errcode='22023'; END IF;
    fingerprint:=md5(tool||args::text);
    PERFORM pg_advisory_xact_lock(hashtextextended(actor||namespace||(args->>'idempotency_key'),0));
    SELECT * INTO receipt FROM app_private.ai_receipts r WHERE r.actor=actor AND r.namespace=namespace AND r.key=args->>'idempotency_key';
    IF FOUND THEN
      IF receipt.fingerprint<>fingerprint THEN RAISE EXCEPTION 'IDEMPOTENCY_MISMATCH' USING errcode='22023'; END IF;
      RETURN receipt.result;
    END IF;
  END IF;
  IF tool='account_get' THEN
    result:=jsonb_build_object('user_id',actor,'scopes',scopes,'all_trips',current_setting('app.ai_all_trips',true)='true',
      'trip_ids',string_to_array(current_setting('app.ai_trip_ids',true),','),'url','/account/ai');
  ELSIF tool IN ('trip_list','trip_get','trip_create','trip_update','trip_archive') THEN result:=app_private.ai_trip_service(tool,args);
  ELSIF tool IN ('idea_search','idea_save_many','idea_update','idea_archive') THEN result:=app_private.ai_idea_service(tool,args);
  ELSIF tool IN ('place_search','place_resolve') THEN result:=app_private.ai_place_start(tool,args);
  ELSIF flight THEN result:=app_private.ai_flight_service(tool,args);
  ELSIF tool='itinerary_apply_changes' THEN result:=app_private.ai_itinerary_service(args);
  ELSIF tool='change_undo' THEN result:=app_private.ai_undo(args);
  ELSE RAISE EXCEPTION 'UNKNOWN_TOOL' USING errcode='22023'; END IF;
  IF write_call THEN
    INSERT INTO app_private.ai_receipts(actor,namespace,key,fingerprint,result)
      VALUES(actor,namespace,args->>'idempotency_key',fingerprint,result); END IF;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION app_private.ai_dispatch(text,jsonb) FROM PUBLIC,anon,authenticated;

-- Generated fail-closed function ACLs. Review rpc-allowlist.json before granting a browser role.
REVOKE EXECUTE ON FUNCTION app_private.ai_dispatch(text,jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION app_private.ai_flight_change(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION app_private.ai_flight_json(research_items,uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION app_private.ai_flight_service(text,jsonb) FROM PUBLIC, anon, authenticated;

COMMIT;
