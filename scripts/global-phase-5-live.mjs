import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";

import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";

import { createGuestTripFixture } from "./lib/guest-trip-fixture.mjs";
import { createGlobalClipboardFixture } from "./lib/global-clipboard-fixture.mjs";
import { verifyPublicTransportSnapshot } from "./lib/public-transport-snapshot-live.mjs";
import { boundedRetryFetch } from "./lib/bounded-fetch-retry.mjs";
import { isMcpPreviewCandidate, verifyMcpPreview } from "./lib/mcp-preview-e2e.mjs";
import { runGlobalBrowserSmoke } from "./lib/phase-5-global-browser-smoke.mjs";
import { signInWithAdminMagicLink } from "./lib/supabase-test-auth.mjs";
import { verifyRouteVariantLimit } from "./lib/route-variant-limit-live.mjs";

const runLabel = `phase5-global-${Date.now()}-${randomUUID()}`;
const timeoutMilliseconds = 20_000;

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required Phase 5 configuration: ${name}`);
  return value;
}

function client(url, key) {
  const retrySafeFetch = (input, init = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    return boundedRetryFetch(input, init, {
      attempts: new Set(["DELETE", "GET", "HEAD"]).has(method) ? 3 : 1,
      retryDelayMs: 250,
      timeoutMs: 12_000,
    });
  };
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: retrySafeFetch },
  });
}

function ok(result, label) {
  if (result.error)
    throw new Error(
      `${label}: ${result.error.code ?? "error"} ${String(result.error.message ?? "").slice(0, 240)}`,
    );
  return result.data;
}

function rows(result, label) {
  const data = ok(result, label);
  return Array.isArray(data) ? data : data == null ? [] : [data];
}

async function bounded(label, operation) {
  let timer;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMilliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function signIn(admin, entry) {
  return signInWithAdminMagicLink({
    admin,
    client: entry.client,
    email: entry.email,
    expectedUserId: entry.id,
    label: entry.label,
    run: bounded,
  });
}

async function requirePasswordCaptcha(url, publishableKey, email, password) {
  if (process.env.PHASE5_EXPECT_SUPABASE_CAPTCHA !== "1") return;
  const probe = client(url, publishableKey);
  const result = await bounded("Supabase password CAPTCHA policy", () =>
    probe.auth.signInWithPassword({ email, password }),
  );
  assert.ok(result.error, "Supabase accepted password login without a CAPTCHA token.");
  assert.match(
    `${result.error.code ?? ""} ${result.error.message ?? ""}`,
    /captcha/i,
    "Supabase rejected password login for a reason other than CAPTCHA.",
  );
  assert.equal(result.data.session, null);
}

async function createBrowserAuthCookies({ admin, email, expectedUserId, publishableKey, url }) {
  const cookieJar = new Map();
  const browserClient = createServerClient(url, publishableKey, {
    cookies: {
      getAll: () => [...cookieJar].map(([name, value]) => ({ name, value })),
      setAll(cookies) {
        for (const { name, value } of cookies) {
          if (value) cookieJar.set(name, value);
          else cookieJar.delete(name);
        }
      },
    },
  });
  await signInWithAdminMagicLink({
    admin,
    client: browserClient,
    email,
    expectedUserId,
    label: "Global browser user A",
    run: bounded,
  });
  const cookies = [...cookieJar].map(([name, value]) => ({ name, value }));
  assert.ok(cookies.length > 0, "Global browser user A did not produce Supabase SSR cookies.");
  return cookies;
}

async function createTrip(database, title) {
  ok(
    await database.rpc("create_trip_v3", {
      trip_currency: "USD",
      trip_day_count: 1,
      trip_end_date: null,
      trip_locale: "en",
      trip_start_date: null,
      trip_timezone: "UTC",
      trip_title: title,
      target_operation_id: randomUUID(),
    }),
    "create_trip",
  );
  const created = rows(await database.from("trips").select("id").eq("title", title), "trip lookup");
  assert.equal(created.length, 1);
  return created[0].id;
}

async function updateTrip(database, tripId, title, expectedVersion) {
  const current = rows(
    await database.from("trips").select("content_version").eq("id", tripId),
    "trip content version",
  )[0];
  ok(
    await database.rpc("update_trip_plan_v2", {
      target_trip_id: tripId,
      trip_currency: "USD",
      trip_day_count: 1,
      trip_end_date: null,
      trip_start_date: null,
      trip_timezone: "UTC",
      trip_title: title,
      expected_version: expectedVersion,
      expected_content_version: current.content_version,
      target_operation_id: randomUUID(),
    }),
    "update_trip_plan_v2",
  );
}

async function verifyGuestImport(database, ownerId) {
  const fixture = createGuestTripFixture("global", runLabel);
  fixture.payload.trip.owner_id = "untrusted-client-owner";
  const parameters = {
    guest_draft_id: fixture.draftId,
    guest_locale: "en",
    guest_payload: fixture.payload,
  };
  const firstId = ok(await database.rpc("import_guest_trip_v1", parameters), "guest import");
  const replayId = ok(
    await database.rpc("import_guest_trip_v1", parameters),
    "guest import replay",
  );
  assert.equal(replayId, firstId, "Guest import replay created a different Trip.");

  const [trips, variants, days, items, places, links] = await Promise.all([
    database.from("trips").select("id,owner_id,title,guest_draft_id").eq("id", firstId),
    database.from("route_variants").select("id,name").eq("trip_id", firstId),
    database.from("trip_days").select("id,title,notes").eq("variant_id", fixture.variantId),
    database
      .from("itinerary_items")
      .select("id,title,notes,price_amount,price_currency,place_id")
      .eq("trip_id", firstId)
      .order("sort_order"),
    database
      .from("places")
      .select("id,source,provider_place_id,coordinate_system")
      .eq("trip_id", firstId),
    database.from("itinerary_item_links").select("id,label,url").eq("item_id", fixture.itemId),
  ]).then((results) =>
    results.map((result, index) => rows(result, `guest import evidence ${index + 1}`)),
  );
  assert.deepEqual(trips, [
    { guest_draft_id: fixture.draftId, id: firstId, owner_id: ownerId, title: fixture.title },
  ]);
  assert.deepEqual(variants, [{ id: fixture.variantId, name: "Main plan" }]);
  assert.deepEqual(days, [{ id: fixture.dayId, notes: "Guest day note", title: "Arrival" }]);
  assert.deepEqual(items, [
    {
      id: fixture.itemId,
      notes: "Guest import fixture",
      place_id: fixture.placeId,
      price_amount: 42.5,
      price_currency: "USD",
      title: `${runLabel} activity`,
    },
    {
      id: fixture.duplicateItemId,
      notes: "Repeated provider place fixture",
      place_id: fixture.placeId,
      price_amount: null,
      price_currency: null,
      title: `${runLabel} repeated activity`,
    },
  ]);
  assert.deepEqual(places, [
    {
      coordinate_system: "wgs84",
      id: fixture.placeId,
      provider_place_id: fixture.providerPlaceId,
      source: "google",
    },
  ]);
  assert.deepEqual(links, [
    { id: fixture.linkId, label: "Details", url: "https://example.com/details" },
  ]);
  return { ...fixture, tripId: firstId };
}

async function requireProviderNeutralPlaceSchema(database) {
  const result = await database
    .from("places")
    .select("source,provider_place_id,coordinate_system")
    .limit(1);
  if (result.error) {
    throw new Error(
      `Controlled Supabase dev is missing the Phase 5 provider-neutral place schema: ${result.error.code ?? "schema_error"}`,
    );
  }
}

function assertPublicProjection(
  projection,
  intendedTitle,
  privateTitle,
  ownerId,
  staleTitles = [],
) {
  assert.equal(projection?.available, true);
  const serialized = JSON.stringify(projection);
  assert.equal(projection.trip?.title, intendedTitle);
  assert.equal(projection.metadata?.title, `${intendedTitle} · ${projection.variant?.name}`);
  for (const forbidden of [
    privateTitle,
    ...staleTitles,
    ownerId,
    "owner_id",
    "object_key",
    "trip-assets/",
    "AMAP_WEB_SERVICE_KEY",
    "CLOUDBASE_API_KEY",
    "CLOUDBASE_CAM_SECRET_ID",
    "CLOUDBASE_CAM_SECRET_KEY",
    "GOOGLE_ROUTES_API_KEY",
    "SUPABASE_SECRET_KEY",
    "tp-cn-access-token",
    "sb-access-token",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `public snapshot leaked ${forbidden}`);
  }
}

async function run() {
  const url = required("NEXT_PUBLIC_SUPABASE_URL");
  const publishableKey = required("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
  const secretKey = required("SUPABASE_SECRET_KEY");
  const admin = client(url, secretKey);
  const password = `${randomBytes(24).toString("base64url")}aA1!`;
  const entries = [];
  const tripIds = [];
  let guestFixture;
  let failure;

  try {
    await requireProviderNeutralPlaceSchema(admin);
    for (const label of ["A", "B", "C"]) {
      const email = `${runLabel}-${label.toLowerCase()}@example.com`;
      const user = ok(
        await admin.auth.admin.createUser({ email, email_confirm: true, password }),
        `create user ${label}`,
      ).user;
      assert.ok(user?.id);
      entries.push({ client: client(url, publishableKey), email, id: user.id, label });
    }
    const [userA, userB, userC] = entries;
    await requirePasswordCaptcha(url, publishableKey, userA.email, password);
    const firstSession = await signIn(admin, userA);
    const restored = ok(
      await userA.client.auth.setSession({
        access_token: firstSession.access_token,
        refresh_token: firstSession.refresh_token,
      }),
      "session restore",
    );
    assert.equal(restored.user?.id, userA.id);
    const refreshed = ok(
      await userA.client.auth.refreshSession({ refresh_token: firstSession.refresh_token }),
      "session refresh",
    );
    assert.equal(refreshed.user?.id, userA.id);

    const intendedTitle = `${runLabel}-published`;
    const variantLimitTrip = await createTrip(userA.client, `${runLabel}-variant-limit`);
    tripIds.push(variantLimitTrip);
    await verifyRouteVariantLimit(userA.client, variantLimitTrip);
    const transportTrip = await createTrip(userA.client, `${runLabel}-transport-modes`);
    tripIds.push(transportTrip);
    await verifyPublicTransportSnapshot(userA.client, transportTrip);
    const savedTitle = `${runLabel}-saved-after-publish`;
    const privateTitle = `${runLabel}-b`;
    const collaboratorTitle = `${runLabel}-collaborator-edit`;
    const aTrip = await createTrip(userA.client, `${runLabel}-a`);
    tripIds.push(aTrip);
    await updateTrip(userA.client, aTrip, intendedTitle, 1);
    ok(
      await userA.client.rpc("update_trip_status", {
        expected_version: 2,
        target_operation_id: randomUUID(),
        target_status: "done",
        target_trip_id: aTrip,
      }),
      "A own update",
    );
    const variant = rows(
      await userA.client
        .from("route_variants")
        .select("id,version")
        .eq("trip_id", aTrip)
        .eq("is_primary", true),
      "A primary variant",
    )[0];
    assert.ok(variant?.id);
    const share = ok(
      await userA.client.rpc("create_share_page_v4", {
        expected_variant_version: variant.version,
        target_operation_id: randomUUID(),
        target_variant_id: variant.id,
      }),
      "A publish automatically synchronized share",
    );
    assert.ok(share?.publicToken);
    assert.equal(
      share.variantVersion,
      variant.version,
      "Publishing returned an artificial source Plan version.",
    );
    assert.equal(
      rows(
        await userA.client.from("route_variants").select("version").eq("id", variant.id),
        "A source Plan version after publish",
      )[0].version,
      variant.version,
      "Publishing changed the source Plan version.",
    );
    await updateTrip(userA.client, aTrip, savedTitle, 3);
    assertPublicProjection(
      ok(
        await userA.client.rpc("get_public_share_page_v3", { shared_token: share.publicToken }),
        "A public page after saved title update",
      ),
      savedTitle,
      privateTitle,
      userA.id,
      [intendedTitle],
    );
    assert.equal(
      ok(
        await userA.client.rpc("invite_trip_collaborator", {
          target_identifier: userB.email,
          target_operation_id: randomUUID(),
          target_trip_id: aTrip,
        }),
        "A email invitation for B",
      ),
      true,
    );
    assert.equal(
      ok(
        await userA.client.rpc("invite_trip_collaborator", {
          target_identifier: `${runLabel}-missing@example.com`,
          target_operation_id: randomUUID(),
          target_trip_id: aTrip,
        }),
        "unregistered email invitation",
      ),
      false,
    );
    ok(await userA.client.auth.signOut(), "A logout");
    assert.equal((await userA.client.auth.getSession()).data.session, null);

    await signIn(admin, userB);
    const bTrip = await createTrip(userB.client, `${runLabel}-b`);
    tripIds.push(bTrip);
    const collaboratorTrip = rows(
      await userB.client.from("trips").select("id,version,content_version").eq("id", aTrip),
      "B collaborator Trips visibility",
    )[0];
    assert.ok(collaboratorTrip);
    const bMembership = rows(
      await userB.client
        .from("trip_members")
        .select("id,role")
        .eq("trip_id", aTrip)
        .eq("user_id", userB.id),
      "B collaborator role",
    )[0];
    assert.equal(bMembership?.role, "collaborator");
    ok(
      await userB.client.rpc("update_trip_plan_v2", {
        target_trip_id: aTrip,
        trip_currency: "USD",
        trip_day_count: 1,
        trip_end_date: null,
        trip_start_date: null,
        trip_timezone: "UTC",
        trip_title: collaboratorTitle,
        expected_version: collaboratorTrip.version,
        expected_content_version: collaboratorTrip.content_version,
        target_operation_id: randomUUID(),
      }),
      "B collaborator trip edit",
    );
    const bConflictSnapshot = rows(
      await userB.client.from("trips").select("version").eq("id", aTrip),
      "B optimistic-lock snapshot",
    )[0];
    await signIn(admin, userA);
    ok(
      await userA.client.rpc("update_trip_status", {
        expected_version: bConflictSnapshot.version,
        target_operation_id: randomUUID(),
        target_status: "open",
        target_trip_id: aTrip,
      }),
      "A wins optimistic-lock race",
    );
    const committedWinner = rows(
      await userB.client.from("trips").select("version").eq("id", aTrip),
      "B observes A committed winner",
    )[0];
    assert.ok(committedWinner.version > bConflictSnapshot.version);
    const staleUpdate = await userB.client.rpc("update_trip_status", {
      expected_version: bConflictSnapshot.version,
      target_operation_id: randomUUID(),
      target_status: "done",
      target_trip_id: aTrip,
    });
    assert.equal(staleUpdate.error?.code, "40001", "B stale save did not return SQLSTATE 40001");
    const latestAfterConflict = rows(
      await userB.client.from("trips").select("version").eq("id", aTrip),
      "B local conflict reload",
    )[0];
    ok(
      await userB.client.rpc("update_trip_status", {
        expected_version: latestAfterConflict.version,
        target_operation_id: randomUUID(),
        target_status: "done",
        target_trip_id: aTrip,
      }),
      "B save after local reload",
    );
    assert.equal(
      ok(
        await userB.client.rpc("invite_trip_collaborator", {
          target_identifier: userC.email,
          target_operation_id: randomUUID(),
          target_trip_id: aTrip,
        }),
        "B collaborator invitation for C",
      ),
      true,
    );
    const cMember = rows(
      await userB.client
        .from("trip_members")
        .select("id")
        .eq("trip_id", aTrip)
        .eq("user_id", userC.id),
      "C membership",
    )[0];
    assert.ok(cMember?.id);
    assert.ok(
      (
        await userB.client.rpc("remove_trip_collaborator", {
          target_member_id: cMember.id,
          target_operation_id: randomUUID(),
          target_trip_id: aTrip,
        })
      ).error,
      "B removed collaborator C",
    );
    assert.ok(
      (
        await userB.client.rpc("delete_trip_v3", {
          expected_content_version: collaboratorTrip.content_version,
          expected_version: collaboratorTrip.version,
          target_operation_id: randomUUID(),
          target_trip_id: aTrip,
        })
      ).error,
      "B deleted A's shared Trip",
    );

    const researchId = randomUUID();
    const uploadSessionId = randomUUID();
    const researchPayload = {
      adultCount: 1,
      category: "flight",
      childCount: 0,
      currency: "USD",
      dayId: null,
      destinationPlaceId: null,
      destinationText: "NRT",
      endDate: null,
      endTime: null,
      itemId: null,
      journeyType: "one_way",
      links: [],
      locationPlaceId: null,
      locationText: null,
      note: "Global collaborator",
      originPlaceId: null,
      originText: "SFO",
      roomCount: null,
      segments: [
        {
          carrier: "ANA",
          departureDate: "2026-10-04",
          destination: "NRT",
          origin: "SFO",
          serviceNumber: "NH 7",
        },
      ],
      sourceUrl: null,
      startDate: "2026-10-04",
      startTime: null,
      title: `${runLabel}-research`,
      totalPriceAmount: 800,
      tripId: aTrip,
    };
    ok(
      await userB.client.rpc("save_research_item_v3", {
        expected_version: null,
        requested_draft_session_id: null,
        requested_item: researchPayload,
        target_operation_id: randomUUID(),
        target_research_item_id: researchId,
        target_trip_id: aTrip,
      }),
      "B collaborator Research create",
    );
    const prepared = ok(
      await userB.client.rpc("prepare_research_asset_v2", {
        expected_research_version: 1,
        requested_byte_size: 128,
        requested_draft_session_id: uploadSessionId,
        requested_filename: "collaborator.pdf",
        requested_media_kind: "pdf",
        requested_mime_type: "application/pdf",
        requested_sha256: "a".repeat(64),
        target_research_item_id: researchId,
        target_trip_id: aTrip,
      }),
      "B collaborator Research attachment prepare",
    );
    ok(
      await userB.client.rpc("finalize_research_asset_v2", {
        expected_research_version: 1,
        target_asset_id: prepared.assetId,
        target_research_item_id: researchId,
        target_trip_id: aTrip,
        thumbnail_ready: false,
        verified_byte_size: 128,
        verified_media_kind: "pdf",
        verified_mime_type: "application/pdf",
        verified_sha256: "a".repeat(64),
      }),
      "B collaborator Research attachment finalize",
    );
    ok(
      await userB.client.rpc("save_research_item_v3", {
        expected_version: 1,
        requested_draft_session_id: uploadSessionId,
        requested_item: researchPayload,
        target_operation_id: randomUUID(),
        target_research_item_id: researchId,
        target_trip_id: aTrip,
      }),
      "B collaborator Research attachment commit",
    );
    const applied = ok(
      await userB.client.rpc("apply_research_item_to_variant_v3", {
        expected_research_version: 2,
        schedule_choice: "automatic",
        target_item_id: null,
        target_operation_id: randomUUID(),
        target_research_item_id: researchId,
        target_trip_id: aTrip,
        target_variant_id: variant.id,
      }),
      "B collaborator Research Apply",
    );
    assert.equal(applied.status, "applied");
    const reverted = ok(
      await userB.client.rpc("revert_research_plan_application_v2", {
        expected_version: 1,
        target_application_id: applied.applicationId,
        target_operation_id: randomUUID(),
        target_trip_id: aTrip,
      }),
      "B collaborator Research Revert",
    );
    assert.equal(reverted.status, "reverted");
    const collaboratorVariantBeforeShare = rows(
      await userB.client.from("route_variants").select("version").eq("id", variant.id),
      "B share variant version",
    )[0].version;
    const collaboratorShare = ok(
      await userB.client.rpc("create_share_page_v4", {
        expected_variant_version: collaboratorVariantBeforeShare,
        target_operation_id: randomUUID(),
        target_variant_id: variant.id,
      }),
      "B collaborator Share Page create",
    );
    assert.ok(collaboratorShare.publicToken);
    assert.equal(collaboratorShare.variantVersion, collaboratorVariantBeforeShare);
    assert.equal(
      rows(
        await userB.client.from("route_variants").select("version").eq("id", variant.id),
        "B source Plan version after publish",
      )[0].version,
      collaboratorVariantBeforeShare,
      "Collaborator publishing changed the source Plan version.",
    );
    ok(await userB.client.auth.signOut(), "B logout");

    ok(
      await userA.client.rpc("remove_trip_collaborator", {
        target_member_id: cMember.id,
        target_operation_id: randomUUID(),
        target_trip_id: aTrip,
      }),
      "A owner removes collaborator C",
    );
    guestFixture = await verifyGuestImport(userA.client, userA.id);
    tripIds.push(guestFixture.tripId);
    assert.equal(
      rows(await userA.client.from("trips").select("id").eq("id", bTrip), "A cross read").length,
      0,
    );
    assert.ok(
      (
        await userA.client
          .from("trips")
          .update({ title: `${runLabel}-forged` })
          .eq("id", bTrip)
          .select("id")
      ).error,
      "authenticated direct UPDATE must be privilege denied",
    );
    assert.ok(
      (await userA.client.from("trips").delete().eq("id", bTrip).select("id")).error,
      "authenticated direct DELETE must be privilege denied",
    );
    assert.ok(
      (
        await userA.client.rpc("update_trip_plan_v2", {
          target_trip_id: bTrip,
          trip_currency: "USD",
          trip_day_count: 1,
          trip_end_date: null,
          trip_start_date: null,
          trip_timezone: "UTC",
          trip_title: `${runLabel}-rpc-forged`,
          expected_version: 1,
          expected_content_version: 1,
          target_operation_id: randomUUID(),
        })
      ).error,
      "A invoked an owner RPC against B",
    );
    assert.ok(
      (
        await userA.client.from("trips").insert({
          currency: "USD",
          day_count: 1,
          owner_id: userB.id,
          status: "open",
          timezone: "UTC",
          title: `${runLabel}-owner-forged`,
        })
      ).error,
      "A forged owner_id",
    );
    if (process.env.PHASE5_REQUIRE_BROWSER_SMOKE === "1")
      await createGlobalClipboardFixture(userA.client, aTrip, variant.id);
    ok(await userA.client.auth.signOut(), "A final logout");

    const anonymous = client(url, publishableKey);
    assert.ok(
      (
        await anonymous.rpc("import_guest_trip_v1", {
          guest_draft_id: guestFixture.draftId,
          guest_locale: "en",
          guest_payload: guestFixture.payload,
        })
      ).error,
      "Anonymous client invoked guest import.",
    );
    const anonymousTrips = await anonymous.from("trips").select("id").in("id", tripIds);
    assert.ok(anonymousTrips.error || rows(anonymousTrips, "anonymous trips").length === 0);
    const projection = ok(
      await anonymous.rpc("get_public_share_page_v3", { shared_token: share.publicToken }),
      "anonymous synchronized snapshot",
    );
    assertPublicProjection(projection, collaboratorTitle, privateTitle, userA.id, [
      intendedTitle,
      savedTitle,
    ]);
    assert.deepEqual(
      ok(
        await anonymous.rpc("get_public_city_photo_sources_v1", {
          shared_token: share.publicToken,
        }),
        "anonymous city-photo scope",
      ),
      [],
      "A published page without saved cities exposes no city sources.",
    );
    if (process.env.PHASE5_REQUIRE_BROWSER_SMOKE === "1") {
      const recoveryPassword = `${randomBytes(18).toString("base64url")}aA1!`;
      const recoveryLink = ok(
        await admin.auth.admin.generateLink({ email: userC.email, type: "recovery" }),
        "create controlled recovery link",
      );
      const recoveryTokenHash = recoveryLink.properties?.hashed_token;
      assert.ok(recoveryTokenHash, "Controlled recovery link did not return a token hash.");
      const guestTripId = await runGlobalBrowserSmoke({
        actorEmails: [userA.email, userB.email],
        authenticatedTitle: collaboratorTitle,
        createAuthCookies: () =>
          createBrowserAuthCookies({
            admin,
            email: userA.email,
            expectedUserId: userA.id,
            publishableKey,
            url,
          }),
        email: userA.email,
        intendedTitle: collaboratorTitle,
        privateTitle,
        publicToken: collaboratorShare.publicToken,
        recoveryPassword,
        recoveryTokenHash,
        tripId: aTrip,
      });
      if (guestTripId) tripIds.push(guestTripId);
      const flightSession = await signIn(admin, userA);
      ok(
        await userA.client.auth.setSession({
          access_token: flightSession.access_token,
          refresh_token: flightSession.refresh_token,
        }),
        "restore owner for flight share snapshot",
      );
      const flightVariantVersion = rows(
        await userA.client.from("route_variants").select("version").eq("id", variant.id),
        "flight Plan version",
      )[0].version;
      const flightShare = ok(
        await userA.client.rpc("create_share_page_v4", {
          expected_variant_version: flightVariantVersion,
          target_operation_id: randomUUID(),
          target_variant_id: variant.id,
        }),
        "publish flight endpoint share",
      );
      const flightProjection = ok(
        await anonymous.rpc("get_public_share_page_v3", {
          shared_token: flightShare.publicToken,
        }),
        "read public flight endpoint snapshot",
      );
      const endpointDay = flightProjection.days.find(
        (day) =>
          day.items.some((item) => item.flightEndpoint?.role === "departure") &&
          day.items.some((item) => item.flightEndpoint?.role === "arrival"),
      );
      assert.ok(endpointDay, "Published flight did not retain both stops on one Plan day.");
      const endpoints = endpointDay.items.filter((item) => item.flightEndpoint);
      assert.ok(endpoints.every((item) => item.type === "activity"));
      assert.ok(
        endpoints.find((item) => item.flightEndpoint.role === "departure").sortOrder <
          endpoints.find((item) => item.flightEndpoint.role === "arrival").sortOrder,
        "Published flight arrival must follow departure in manual order.",
      );
      const sha = process.env.PHASE5_CANDIDATE_SHA;
      if (await isMcpPreviewCandidate(sha)) {
        const tripId = await createTrip(userA.client, runLabel + "-mcp");
        tripIds.push(tripId);
        await verifyMcpPreview({
          sha,
          tripId,
          userId: userA.id,
          cookies: await createBrowserAuthCookies({
            admin,
            email: userA.email,
            expectedUserId: userA.id,
            publishableKey,
            url,
          }),
        });
      }
      ok(await userA.client.auth.signOut(), "flight share owner logout");
    }
    const expired = await anonymous.auth.setSession({
      access_token: "expired.invalid.token",
      refresh_token: "expired-invalid-refresh",
    });
    assert.ok(expired.error || !expired.data.session, "expired tokens established a session");
  } catch (error) {
    failure = error;
  } finally {
    try {
      const ownerIds = entries.map(({ id }) => id);
      if (ownerIds.length)
        ok(await admin.from("trips").delete().in("owner_id", ownerIds), "trip cleanup");
      for (const entry of entries) ok(await admin.auth.admin.deleteUser(entry.id), "user cleanup");
      const tripResidue = ownerIds.length
        ? ((
            await admin
              .from("trips")
              .select("id", { count: "exact", head: true })
              .in("owner_id", ownerIds)
          ).count ?? 0)
        : 0;
      const userResidue = await Promise.all(
        entries.map(({ id }) =>
          admin.auth.admin.getUserById(id).then(({ data }) => Number(Boolean(data.user))),
        ),
      );
      const residue = {
        temporaryUsers: userResidue.reduce((sum, value) => sum + value, 0),
        trips: tripResidue,
      };
      process.stdout.write(`Global Phase 5 residue audit: ${JSON.stringify(residue)}.\n`);
      assert.deepEqual(residue, { temporaryUsers: 0, trips: 0 });
    } catch (cleanupError) {
      failure = failure
        ? new AggregateError(
            [failure, cleanupError],
            "Global live suite failed and residue remains",
          )
        : cleanupError;
    }
  }
  if (failure) throw failure;
  process.stdout.write(
    "Global Phase 5 Auth, CRUD, RPC, A/B RLS, automatic share synchronization, and zero-residue checks passed.\n",
  );
}

await run();
