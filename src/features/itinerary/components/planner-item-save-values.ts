import {
  itemFormCapabilities,
  plannerItemTitle,
} from "@/features/itinerary/components/planner-item-form-config";
import { isDestinationActivity } from "@/features/itinerary/activity-order";
import type { PlannerItemFormState } from "@/features/itinerary/components/use-planner-item-form-state";
import { plannerJourneyFieldCapabilities } from "@/features/itinerary/transport-form-fields";
import type { ItineraryItem, ItineraryItemType } from "@/features/itinerary/types";
import type { Json } from "@/types/database";
import { parsedPriceExpression } from "@/lib/price-expression";

/** Builds the create/update payload from the live form state, unchanged by the step grouping. */
export function plannerItemSaveValues({
  item,
  state,
  tripId,
  type,
  variantId,
}: {
  item?: ItineraryItem;
  state: PlannerItemFormState;
  tripId: string;
  type: ItineraryItemType;
  variantId: string;
}) {
  const {
    arrivalTime,
    arrivalDate,
    carAction,
    carProvider,
    destination,
    destinationPlace,
    departureDate,
    existingDetails,
    links,
    insertAfterItemId,
    notes,
    origin,
    originPlace,
    place,
    priceAmount,
    priceCurrency,
    serviceNumber,
    startTime,
    title,
    transportMode,
  } = state;
  const savedTitle = plannerItemTitle({
    carAction,
    placeName: place?.displayName,
    title,
    transportMode,
    type,
  });
  if (!savedTitle) return null;
  const journey = plannerJourneyFieldCapabilities(type, transportMode);
  const placeText = place?.formattedAddress ?? place?.displayName ?? null;
  const details: Record<string, Json> =
    type === "car_rental"
      ? {
          ...existingDetails,
          action: carAction,
          address: placeText,
          provider: carProvider || null,
        }
      : type === "hotel"
        ? { ...existingDetails, address: placeText }
        : type === "meal"
          ? { ...existingDetails, location: placeText }
          : ["transport", "flight", "train"].includes(type)
            ? {
                ...existingDetails,
                arrivalTime: journey.arrivalTime ? arrivalTime || null : null,
                arrivalDate: journey.dates ? arrivalDate || null : null,
                departureDate: journey.dates ? departureDate || null : null,
                departureTime: journey.departureTime ? startTime || null : null,
                destination: journey.endpoints
                  ? destinationPlace?.displayName || destination || null
                  : null,
                destinationPlace:
                  journey.endpoints &&
                  (destinationPlace?.provider === "google" ||
                    destinationPlace?.provider === "amap") &&
                  destinationPlace.providerPlaceId
                    ? (destinationPlace as unknown as Json)
                    : null,
                mode: type === "transport" ? transportMode : type,
                origin: journey.endpoints ? originPlace?.displayName || origin || null : null,
                originPlace:
                  journey.endpoints &&
                  (originPlace?.provider === "google" || originPlace?.provider === "amap") &&
                  originPlace.providerPlaceId
                    ? (originPlace as unknown as Json)
                    : null,
                serviceNumber: journey.serviceNumber ? serviceNumber || null : null,
              }
            : type === "activity"
              ? { ...existingDetails, location: placeText }
              : {};
  const { supportsLink, supportsPlace, supportsPrice, supportsTime } = itemFormCapabilities(
    type,
    carAction,
  );
  const providerPlace =
    (place?.provider === "google" || place?.provider === "amap") && place.providerPlaceId
      ? {
          administrativeAreaName: place.administrativeAreaName,
          countryCode: place.countryCode,
          coordinateSystem: "wgs84" as const,
          displayName: place.displayName,
          formattedAddress: place.formattedAddress,
          latitude: place.latitude,
          ...(place.localitySource ===
            (place.provider === "google" ? "google_address_component" : "amap_poi") &&
            place.localityKind !== "legacy_city" && {
              localityKind: place.localityKind,
              localityName: place.localityName,
              localitySource: place.localitySource,
            }),
          longitude: place.longitude,
          provider: place.provider,
          providerPlaceId: place.providerPlaceId,
        }
      : undefined;
  const price = priceAmount.trim() ? parsedPriceExpression(priceAmount) : null;
  if (supportsPrice && price === undefined) throw new Error("The price expression is incomplete.");
  return {
    bookingUrl: supportsLink ? (links[0]?.url ?? "") : "",
    links: supportsLink ? links : [],
    insertAfterItemId:
      (!item || state.orderChanged) &&
      isDestinationActivity({ type }) &&
      (type === "hotel" || (!startTime && !arrivalTime))
        ? insertAfterItemId
        : undefined,
    details: details as never,
    endTime: journey.arrivalTime ? arrivalTime : "",
    notes,
    priceAmount: supportsPrice ? price : null,
    priceCurrency: supportsPrice && priceAmount.trim() ? priceCurrency : null,
    startTime: supportsTime && (type !== "transport" || journey.departureTime) ? startTime : "",
    title: savedTitle,
    tripId,
    type,
    variantId,
    // The saved UUID belongs to the old provider location. Reusing it would
    // merge the replacement into the old marker until the server responds.
    placeId:
      supportsPlace &&
      place &&
      (!providerPlace ||
        (item?.place?.provider === providerPlace.provider &&
          item.place.providerPlaceId === providerPlace.providerPlaceId))
        ? item?.place_id
        : null,
    placeSnapshot: supportsPlace ? providerPlace : undefined,
  };
}
