import { orderFlightStopSlots, orderFlightJourneySlots } from "../itinerary/flight-stop-order.ts";
import type { PublicItineraryDay, PublicItineraryItem } from "./types";
import { transportModeLabels } from "../itinerary/types.ts";
import { publicTransportMode } from "./public-transport-mode.ts";
import { compareCanonicalItemOrder } from "../itinerary/canonical-item-order.ts";

export function orderedPublicItems(day: PublicItineraryDay) {
  return orderFlightStopSlots(
    orderFlightJourneySlots(
      day.items
        .slice()
        .sort((left, right) =>
          compareCanonicalItemOrder(
            { id: left.ref, type: left.type, order: left.sortOrder },
            { id: right.ref, type: right.type, order: right.sortOrder },
          ),
        ),
      (item) =>
        item.type === "flight" || (item.type === "transport" && item.transport?.mode === "flight")
          ? { time: item.startTime?.slice(0, 5) }
          : null,
    ),
    (item) =>
      item.flightEndpoint && !item.flightEndpoint.manualOrder
        ? { ...item.flightEndpoint, time: item.startTime?.slice(0, 5) }
        : null,
  );
}

const transferTypes = new Set(["transport", "flight", "train"]);

export function isPublicTransfer(item: PublicItineraryItem) {
  return transferTypes.has(item.type);
}

function isPublicDestination(item: PublicItineraryItem) {
  return ["activity", "meal", "hotel"].includes(item.type);
}

function isPublicTravel(item: PublicItineraryItem) {
  return isPublicTransfer(item) || item.type === "car_rental";
}

function uniqueLabelParts(values: Array<string | undefined>) {
  return values.filter((value, index, entries): value is string =>
    Boolean(value && entries.findIndex((entry) => entry === value) === index),
  );
}

export function publicTransferItemLabel(item: PublicItineraryItem) {
  const time = item.startTime?.slice(0, 5) ?? item.scheduleLabel;
  return uniqueLabelParts([
    time,
    publicTransportSupportingTitle(item) || publicTransportShortLabel(item),
    publicTransportRouteLabel(item),
    item.transport?.serviceNumber,
    item.place?.displayName,
  ]).join(" · ");
}

export function publicTransportRouteLabel(item: PublicItineraryItem) {
  const origin = item.transport?.origin;
  const destination = item.transport?.destination;
  if (origin && destination) return `${origin} → ${destination}`;
  if (origin) return `From ${origin}`;
  if (destination) return `To ${destination}`;
  return "";
}

export function publicTransportShortLabel(item: PublicItineraryItem) {
  const mode = publicTransportMode(item);
  return mode ? transportModeLabels[mode] : "Transport";
}

function normalizedTransportText(value: string) {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

export function publicTransportSupportingTitle(item: PublicItineraryItem) {
  const title = item.title.trim();
  if (normalizedTransportText(title) === normalizedTransportText(publicTransportShortLabel(item))) {
    return "";
  }

  const origin = item.transport?.origin?.trim();
  const destination = item.transport?.destination?.trim();
  const normalizedTitle = normalizedTransportText(title);
  const repeatsStructuredRoute =
    origin &&
    destination &&
    normalizedTitle.includes(normalizedTransportText(origin)) &&
    normalizedTitle.includes(normalizedTransportText(destination));
  return repeatsStructuredRoute ? "" : title;
}

export function publicRentalItemLabel(item: PublicItineraryItem) {
  const time = item.startTime?.slice(0, 5) ?? item.scheduleLabel;
  const rentalAction = item.carRental?.action
    ? item.carRental.action === "pickup"
      ? "Rental car pickup"
      : "Rental car return"
    : "Rental car";
  const details = uniqueLabelParts([
    time,
    item.carRental?.company ?? item.title,
    item.place?.displayName,
  ]).join(" · ");
  return `${rentalAction}: ${details}`;
}

type PublicJourneyGroupKind = "activity" | "meal";
type PublicJourneyGroup = {
  items: PublicItineraryItem[];
  kind: PublicJourneyGroupKind;
};

function publicJourneyKind(item: PublicItineraryItem): PublicJourneyGroupKind {
  if (item.type === "meal") return "meal";
  return "activity";
}

export function publicDayJourney(day: PublicItineraryDay) {
  function grouped(items: PublicItineraryItem[]) {
    const groups: PublicJourneyGroup[] = [];
    for (const item of items) {
      const kind = publicJourneyKind(item);
      const previous = groups.at(-1);
      if (previous?.kind === kind) previous.items.push(item);
      else groups.push({ items: [item], kind });
    }
    return groups;
  }

  const ordered = orderedPublicItems(day).filter(({ type }) => type !== "location");
  const destinations = ordered.filter((item) => isPublicDestination(item) && item.type !== "hotel");
  const travel = ordered.filter(isPublicTravel);
  const notes = ordered.filter(({ type }) => type === "note");
  return {
    groups: grouped(destinations),
    notes,
    stays: ordered.filter(({ type }) => type === "hotel"),
    transport: travel,
  };
}

function normalizedCityName(value?: string) {
  return value?.trim().toLocaleLowerCase().replace(/\s+/g, " ") ?? "";
}

function adjacentUniqueLabels(entries: Array<{ key: string; label: string }>) {
  return entries
    .filter((entry, index) => entry.key !== entries[index - 1]?.key)
    .map(({ label }) => label);
}

export function publicDayCitySequence(day: PublicItineraryDay) {
  const canonical = orderedPublicItems(day).flatMap((item) => {
    if (!["activity", "car_rental", "hotel", "meal"].includes(item.type)) return [];
    const label = item.place?.localityName?.trim();
    if (!label) return [];
    return [
      {
        key: `${item.place?.countryCode?.toUpperCase() ?? ""}:${normalizedCityName(label)}`,
        label,
      },
    ];
  });
  if (canonical.length) return adjacentUniqueLabels(canonical);
  if (day.localities?.length)
    return adjacentUniqueLabels(
      day.localities.map((label) => ({ key: normalizedCityName(label), label })),
    );
  const cityItems = orderedPublicItems(day).filter((item) => item.type === "location");
  if (!cityItems.length) return day.city ? [day.city] : [];
  return adjacentUniqueLabels(
    cityItems.map((item) => ({
      key: `${item.place?.countryCode?.toUpperCase() ?? ""}:${normalizedCityName(
        item.place?.localityName || item.place?.displayName || item.title,
      )}`,
      label: item.place?.localityName?.trim() || item.place?.displayName?.trim() || item.title,
    })),
  );
}

export function publicDayCityLabel(day: PublicItineraryDay, condensed = false) {
  const cities = publicDayCitySequence(day);
  const departureCity = day.departureCity?.trim();
  if (departureCity && normalizedCityName(departureCity) !== normalizedCityName(cities[0])) {
    cities.unshift(departureCity);
  }
  if (!cities.length) return "";
  if (!condensed || cities.length <= 3) return cities.join(" → ");
  return `${cities[0]} → … → ${cities.at(-1)}`;
}

export function safeExternalUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

const semanticActionLabels = new Set([
  "Booking",
  "Check in",
  "Directions",
  "Menu",
  "Open",
  "Ticket",
  "Tickets",
  "Website",
]);

export function actionLabel(value: string) {
  const normalized = value.trim();
  return semanticActionLabels.has(normalized) ? normalized : "Open";
}

export function formatDistance(meters?: number | null) {
  if (meters === null || meters === undefined) return null;
  return meters < 1_000 ? `${Math.round(meters)} m` : `${(meters / 1_000).toFixed(1)} km`;
}

export function formatDuration(seconds?: number | null, locale: "en" | "zh-CN" = "en") {
  if (seconds === null || seconds === undefined) return null;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return locale === "zh-CN" ? `${minutes} 分钟` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (locale === "zh-CN") return remainder ? `${hours} 小时 ${remainder} 分钟` : `${hours} 小时`;
  return remainder ? `${hours} hr ${remainder} min` : `${hours} hr`;
}
