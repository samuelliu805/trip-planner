"use server";

import { revalidatePath } from "next/cache";

import { MapsProviderConfigurationError } from "@/lib/providers/maps/provider";
import { wgs84Coordinates } from "@/lib/providers/maps/types";
import { RouteProviderError } from "@/lib/providers/routes/errors";
import { resolveRouteProvider } from "@/lib/providers/routes/resolver.server";
import { getBackendCapabilities, getRelationalDatabase } from "@/platform/composition/server";
import { buildRouteLegSignature } from "@/features/routes/signatures";
import { mapWithConcurrency } from "@/features/routes/calculator";
import type { RouteLegMode } from "@/features/routes/types";

import { getPublicItinerary, listPublicItineraryLinks } from "./data";
import {
  publicDayRoutePlan,
  publicDayStopOrderMatches,
  publicOverviewStops,
} from "./public-map-model";
import {
  linkMutationSchema,
  publicItineraryLinkSchema,
  publicItinerarySettingsSchema,
  publicOverviewRouteCalculationInputSchema,
  publicRouteCalculationInputSchema,
  publicRouteCalculationSchema,
  type PublicItinerarySettingsInput,
} from "./schema";
import type { PublicRouteCalculation, ShareActionResult } from "./types";
import { registeredPublicTemplateKey } from "./templates/registry";
import { reportSharingMutation } from "./telemetry.server";

type PublicCalculationStop = {
  latitude: number;
  longitude: number;
  ref: string;
};

function managementError(error?: string) {
  if (error?.includes("PUBLIC_DAY_PHOTO_UNAVAILABLE"))
    return "A selected photo is no longer shared on that day. Choose another photo or reset to automatic.";
  if (error?.includes("PUBLIC_LINK_ACTIVE_EXISTS"))
    return "This route already has an active public link.";
  if (error?.includes("PUBLIC_TEMPLATE_UNAVAILABLE"))
    return "Choose an available built-in public template.";
  if (error?.includes("PUBLIC_IMAGE_DAY_RANGE_INVALID"))
    return "Choose an image range within this trip.";
  if (error?.match(/OWNER|permission|row-level security/i))
    return "Only the trip owner can manage public links.";
  return "The public link could not be changed. Try again.";
}

const managementCode = (code?: string): "conflict" | "forbidden" | "unexpected" =>
  code === "40001" ? "conflict" : code === "42501" ? "forbidden" : "unexpected";

export async function loadPublicItineraryLinks(tripId: string) {
  return listPublicItineraryLinks(tripId);
}

const rpcSettings = (input: PublicItinerarySettingsInput) => ({
  requested_allow_long_image_download: input.allowLongImageDownload,
  requested_allow_route_explore: input.allowRouteExplore,
  requested_default_view: input.defaultView,
  ...(input.longImageEndDayNumber === null
    ? {}
    : { requested_long_image_end_day_number: input.longImageEndDayNumber }),
  requested_long_image_qr_destination: input.longImageQrDestination,
  ...(input.longImageQrSharePageId === null
    ? {}
    : { requested_long_image_qr_share_page_id: input.longImageQrSharePageId }),
  ...(input.longImageStartDayNumber === null
    ? {}
    : { requested_long_image_start_day_number: input.longImageStartDayNumber }),
  requested_share_description: input.shareDescription,
  requested_share_title: input.shareTitle,
  requested_show_addresses: input.showAddresses,
  requested_show_attachments: input.showAttachments,
  requested_show_map_routes: input.showMapRoutes,
  requested_show_notes: input.showNotes,
  requested_show_place_photos: input.showPlacePhotos,
  requested_show_quick_action_links: input.showQuickActionLinks,
  requested_show_times: input.showTimes,
  requested_template_id: input.templateId,
  requested_template_version: input.templateVersion,
});

export async function createPublicItineraryLink(
  rawInput: PublicItinerarySettingsInput,
): Promise<ShareActionResult> {
  if (!getBackendCapabilities().signedUrls)
    return { error: "Public sharing is not supported by this backend." };
  const parsed = publicItinerarySettingsSchema.safeParse(rawInput);
  if (!parsed.success)
    return reportSharingMutation({
      artifact: "page",
      mutation: "publish",
      operationId: rawInput.operationId,
      result: { error: "Review the public link settings." },
    });
  if (!registeredPublicTemplateKey(parsed.data.templateId, parsed.data.templateVersion))
    return reportSharingMutation({
      artifact: "page",
      mutation: "publish",
      operationId: parsed.data.operationId,
      result: { error: "Review the public link settings." },
    });
  const database = await getRelationalDatabase();
  const args = {
    expected_variant_version: parsed.data.expectedVariantVersion,
    target_operation_id: parsed.data.operationId,
    target_variant_id: parsed.data.variantId,
    ...rpcSettings(parsed.data),
  };
  const { data, error } = parsed.data.dayPhotos
    ? await database.rpc("create_share_page_v5", {
        ...args,
        requested_day_photos: parsed.data.showAttachments ? parsed.data.dayPhotos : {},
      })
    : await database.rpc("create_share_page_v4", args);
  if (error)
    return reportSharingMutation({
      artifact: "page",
      mutation: "publish",
      operationId: parsed.data.operationId,
      result: { error: managementError(error.message), code: managementCode(error.code) },
    });
  await reportSharingMutation({
    artifact: "page",
    mutation: "publish",
    operationId: parsed.data.operationId,
    result: { data: true },
  });
  const link = publicItineraryLinkSchema.safeParse(data);
  if (!link.success) return { error: "The new public link could not be read." };
  if (link.data.tripId) revalidatePath(`/trips/${link.data.tripId}`);
  return { data: link.data };
}

export async function updatePublicItineraryLink(
  linkId: string,
  expectedVersion: number,
  rawInput: PublicItinerarySettingsInput,
): Promise<ShareActionResult> {
  if (!getBackendCapabilities().signedUrls)
    return { error: "Public sharing is not supported by this backend." };
  const settings = publicItinerarySettingsSchema.safeParse(rawInput);
  if (!settings.success)
    return reportSharingMutation({
      artifact: "page",
      mutation: "settings",
      operationId: rawInput.operationId,
      result: { error: "Review the public link settings." },
    });
  if (!registeredPublicTemplateKey(settings.data.templateId, settings.data.templateVersion))
    return reportSharingMutation({
      artifact: "page",
      mutation: "settings",
      operationId: settings.data.operationId,
      result: { error: "Review the public link settings." },
    });
  const database = await getRelationalDatabase();
  const args = {
    expected_version: expectedVersion,
    target_operation_id: settings.data.operationId,
    target_share_page_id: linkId,
    ...rpcSettings(settings.data),
  };
  const { data, error } = settings.data.dayPhotos
    ? await database.rpc("update_share_page_v5", {
        ...args,
        requested_day_photos: settings.data.showAttachments ? settings.data.dayPhotos : {},
      })
    : await database.rpc("update_share_page_v4", args);
  if (error)
    return reportSharingMutation({
      artifact: "page",
      mutation: "settings",
      operationId: settings.data.operationId,
      result: { error: managementError(error.message), code: managementCode(error.code) },
    });
  await reportSharingMutation({
    artifact: "page",
    mutation: "settings",
    operationId: settings.data.operationId,
    result: { data: true },
  });
  const link = publicItineraryLinkSchema.safeParse(
    data && typeof data === "object" && !Array.isArray(data)
      ? { ...data, variantVersion: settings.data.expectedVariantVersion }
      : data,
  );
  if (!link.success) return { error: "The saved public link could not be read." };
  if (link.data.tripId) revalidatePath(`/trips/${link.data.tripId}`);
  return { data: link.data };
}

export async function revokePublicItineraryLink(rawInput: {
  expectedVersion: number;
  linkId: string;
  operationId: string;
  tripId: string;
}): Promise<ShareActionResult<null>> {
  if (!getBackendCapabilities().signedUrls)
    return { error: "Public sharing is not supported by this backend." };
  const input = linkMutationSchema.safeParse(rawInput);
  if (!input.success)
    return reportSharingMutation({
      artifact: "page",
      mutation: "revoke",
      operationId: rawInput.operationId,
      result: { error: "The public link request is invalid." },
    });
  const database = await getRelationalDatabase();
  const { error } = await database.rpc("revoke_share_page_v2", {
    expected_version: input.data.expectedVersion,
    target_operation_id: input.data.operationId,
    target_share_page_id: input.data.linkId,
  });
  if (error)
    return reportSharingMutation({
      artifact: "page",
      mutation: "revoke",
      operationId: input.data.operationId,
      result: { error: managementError(error.message), code: managementCode(error.code) },
    });
  revalidatePath(`/trips/${input.data.tripId}`);
  return reportSharingMutation({
    artifact: "page",
    mutation: "revoke",
    operationId: input.data.operationId,
    result: { data: null },
  });
}

async function calculatePublicStops({
  legModes,
  signatureScope,
  stops,
}: {
  legModes: RouteLegMode[];
  signatureScope: string;
  stops: PublicCalculationStop[];
}): Promise<ShareActionResult<PublicRouteCalculation>> {
  try {
    const routeProvider = resolveRouteProvider();
    const tasks = legModes.map((mode, index) => {
      const origin = stops[index];
      const destination = stops[index + 1];
      const originCoordinates = wgs84Coordinates(origin.latitude, origin.longitude);
      const destinationCoordinates = wgs84Coordinates(destination.latitude, destination.longitude);
      const legSignature = buildRouteLegSignature(
        { dayId: signatureScope, tripId: "public", variantId: "public" },
        index + 1,
        { coordinates: originCoordinates, itemId: origin.ref },
        { coordinates: destinationCoordinates, itemId: destination.ref },
        mode,
        routeProvider.id,
      );
      return () =>
        routeProvider.calculateLeg({
          destination: destinationCoordinates,
          legSignature,
          mode,
          origin: originCoordinates,
          position: index + 1,
        });
    });
    const calculated = await mapWithConcurrency(tasks, 3);
    const safeResult = {
      legs: calculated.map((leg) => ({
        distanceMeters: leg.distanceMeters,
        durationSeconds: leg.durationSeconds,
        geometry: leg.geometry,
        mode: leg.mode,
        position: leg.position,
      })),
      totalDistanceMeters: calculated.reduce((total, leg) => total + leg.distanceMeters, 0),
      totalDurationSeconds: calculated.every((leg) => leg.durationSeconds !== null)
        ? calculated.reduce((total, leg) => total + (leg.durationSeconds ?? 0), 0)
        : null,
    };
    const parsed = publicRouteCalculationSchema.safeParse(safeResult);
    return parsed.success ? { data: parsed.data } : { error: "Route unavailable. Try again." };
  } catch (error) {
    if (error instanceof MapsProviderConfigurationError) return { error: error.message };
    if (error instanceof RouteProviderError) return { error: error.message };
    return { error: "Route unavailable. Keep the stop sequence and try again." };
  }
}

export async function calculatePublicOverviewRoute(
  rawInput: unknown,
): Promise<ShareActionResult<PublicRouteCalculation>> {
  const input = publicOverviewRouteCalculationInputSchema.safeParse(rawInput);
  if (!input.success)
    return { error: input.error.issues[0]?.message ?? "Review the whole-trip route." };

  const itinerary = await getPublicItinerary(input.data.token);
  if (!itinerary?.settings.allowRouteExplore)
    return { error: "Route exploration is unavailable for this itinerary." };
  const sharedStops = publicOverviewStops(itinerary);
  if (
    sharedStops.length !== input.data.stopRefs.length ||
    sharedStops.some(({ ref }, index) => ref !== input.data.stopRefs[index])
  )
    return { error: "The shared stage route changed. Refresh and try again." };

  return calculatePublicStops({
    legModes: input.data.legModes,
    signatureScope: "public-overview",
    stops: sharedStops.map(({ latitude, longitude, ref }) => ({ latitude, longitude, ref })),
  });
}

export async function calculatePublicRoute(
  rawInput: unknown,
): Promise<ShareActionResult<PublicRouteCalculation>> {
  const input = publicRouteCalculationInputSchema.safeParse(rawInput);
  if (!input.success)
    return { error: input.error.issues[0]?.message ?? "Review the temporary route." };

  const itinerary = await getPublicItinerary(input.data.token);
  if (!itinerary?.settings.allowRouteExplore)
    return { error: "Route exploration is unavailable for this itinerary." };
  const day = itinerary.days.find(({ ref }) => ref === input.data.dayRef);
  if (!day) return { error: "The shared route changed. Refresh and try again." };

  const routePlan = publicDayRoutePlan(itinerary, day.ref);
  const candidates = new Map(routePlan.items.map((item) => [item.ref, item]));
  const stops = input.data.stopRefs.map((ref) => candidates.get(ref));
  if (stops.some((stop) => !stop?.place))
    return { error: "Temporary routes can use only shared itinerary stops." };
  if (!publicDayStopOrderMatches(routePlan, input.data.stopRefs))
    return { error: "Keep the shared itinerary stop order." };

  return calculatePublicStops({
    legModes: input.data.legModes,
    signatureScope: day.ref,
    stops: stops.map((stop) => ({
      latitude: stop!.place!.latitude!,
      longitude: stop!.place!.longitude!,
      ref: stop!.ref,
    })),
  });
}
