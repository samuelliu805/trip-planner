import { v5 as uuidV5 } from "uuid";
import { placeSnapshotFromJson } from "../../lib/providers/places/types.ts";
import {
  flightEndpointParentId,
  flightEndpointRole,
  type FlightEndpointRole,
} from "./flight-endpoints.ts";
import type { ItineraryItem, PlannerDay } from "./types.ts";
import type { Json } from "../../types/database.ts";

function fields(value: Json | undefined) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function journeyPlace(
  details: Record<string, Json | undefined>,
  key: "origin" | "destination",
) {
  const placeKey = key + "Place";
  if (placeKey in details) return placeSnapshotFromJson(details[placeKey]);
  const segments = details.ideaSegments;
  const segment = fields(Array.isArray(segments) ? segments.at(key === "origin" ? 0 : -1) : null);
  return !(key in details) || segment[key] === details[key]
    ? placeSnapshotFromJson(segment[placeKey])
    : null;
}

export function journeyMode(item: ItineraryItem) {
  const mode = item.type === "transport" ? fields(item.details).mode : item.type;
  if (mode === "flight" || mode === "train") return mode;
  return item.type === "transport" ? "transport" : null;
}

function projectedStop(
  day: PlannerDay,
  parent: ItineraryItem,
  role: FlightEndpointRole,
  existing?: ItineraryItem,
  sibling?: ItineraryItem,
): ItineraryItem | null {
  const mode = journeyMode(parent);
  if (!mode) return null;
  const details = fields(parent.details);
  const key = role === "departure" ? "origin" : "destination";
  const snapshot = journeyPlace(details, key);
  const name = details[key];
  const title = (typeof name === "string" ? name.trim() : "") || snapshot?.displayName;
  if (!title) return null;
  const id = existing?.id ?? uuidV5(role, parent.id);
  const matchingPlace =
    snapshot &&
    day.items.find(
      ({ place }) =>
        place?.provider === snapshot.provider && place.providerPlaceId === snapshot.providerPlaceId,
    )?.place;
  const place = snapshot
    ? {
        ...snapshot,
        id:
          matchingPlace?.id ??
          uuidV5(JSON.stringify([snapshot.provider, snapshot.providerPlaceId]), parent.trip_id),
      }
    : !(key + "Place" in details) && existing?.title === title
      ? existing.place
      : null;
  const date = details[role + "Date"] || day.date;
  const rawTime =
    details[role + "Time"] || (role === "departure" ? parent.start_time : parent.end_time);
  const time =
    typeof rawTime === "string" && /^\d{2}:\d{2}(:\d{2})?$/.test(rawTime) ? rawTime : null;
  const departure = role === "departure";
  return {
    ...existing,
    id,
    day_id: day.id,
    trip_id: parent.trip_id,
    variant_id: parent.variant_id,
    title: title.slice(0, 200),
    type: "activity",
    place: place ?? null,
    place_id: place?.id ?? null,
    details: {
      flightEndpointParentId: parent.id,
      flightEndpointRole: role,
      ...(date && { flightEndpointDate: date }),
      ...(mode !== "flight" && { journeyEndpointMode: mode }),
      ...((fields(existing?.details).journeyEndpointManualOrder === true ||
        fields(sibling?.details).journeyEndpointManualOrder === true) && {
        journeyEndpointManualOrder: true,
      }),
    },
    sort_order:
      existing?.sort_order ??
      (departure
        ? Math.min(parent.sort_order - 1, sibling ? sibling.sort_order - 1 : Infinity)
        : Math.max(parent.sort_order + 1, sibling ? sibling.sort_order + 1 : -Infinity)),
    start_time: time,
    end_time: null,
    schedule_kind: time ? "exact" : "none",
    schedule_text: null,
    price_amount: null,
    price_currency: null,
    notes: null,
    booking_url: null,
    created_at: existing?.created_at ?? parent.created_at,
    updated_at: parent.updated_at,
    version: existing?.version ?? 1,
  };
}

/** Mirror the deferred database trigger using the same identities while an edit is pending. */
export function syncJourneyStops(day: PlannerDay, parentId: string): PlannerDay {
  const parent = day.items.find(({ id }) => id === parentId);
  const stops = day.items.filter((item) => flightEndpointParentId(item) === parentId);
  if ((!parent || !journeyMode(parent)) && !stops.length) return day;
  const departure = stops.find((item) => flightEndpointRole(item) === "departure");
  const arrival = stops.find((item) => flightEndpointRole(item) === "arrival");
  const from = parent && projectedStop(day, parent, "departure", departure, arrival);
  const to = parent && projectedStop(day, parent, "arrival", arrival, from ?? undefined);
  return {
    ...day,
    items: [
      ...day.items.filter((item) => !stops.includes(item)),
      ...(from ? [from] : []),
      ...(to ? [to] : []),
    ],
  };
}
