import type { ItineraryItem } from "./types.ts";

function normalized(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalized);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, normalized(entry)]),
    );
  return value;
}

export function itemEditableSnapshot(item: ItineraryItem) {
  return JSON.stringify(
    normalized({
      title: item.title,
      type: item.type,
      day: item.day_id,
      notes: item.notes,
      details: item.details,
      start: item.start_time?.slice(0, 5) ?? null,
      end: item.end_time?.slice(0, 5) ?? null,
      price: item.price_amount,
      currency: item.price_currency,
      placeId: item.place_id,
      booking: item.booking_url,
      links: item.links?.map(({ label, url }) => ({ label, url })) ?? [],
    }),
  );
}

// A queued edit may be followed by Undo before the place has a database ID.
// Provider identity is stable across that acknowledgement.
function providerItemSnapshot(item: ItineraryItem) {
  const providerId = item.place?.providerPlaceId;
  return itemEditableSnapshot({
    ...item,
    notes: item.notes?.trim() || null,
    booking_url: item.booking_url || null,
    place_id: providerId ? item.place!.provider + ":" + providerId : item.place_id,
  });
}

// A provider may keep the same place ID when the map pin is corrected.
export function localItemSnapshot(item: ItineraryItem) {
  const snapshot = providerItemSnapshot(item);
  return item.place && Number.isFinite(item.place.latitude) && Number.isFinite(item.place.longitude)
    ? JSON.stringify([snapshot, item.place.latitude.toFixed(7), item.place.longitude.toFixed(7)])
    : snapshot;
}

export function matchesLocalSnapshot(item: ItineraryItem, expected: string) {
  // Older durable operations contain just the provider ID or the raw database ID.
  return (
    localItemSnapshot(item) === expected ||
    providerItemSnapshot(item) === expected ||
    itemEditableSnapshot(item) === expected
  );
}
