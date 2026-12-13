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
export function localItemSnapshot(item: ItineraryItem) {
  const providerId = item.place?.providerPlaceId;
  return itemEditableSnapshot({
    ...item,
    notes: item.notes?.trim() || null,
    booking_url: item.booking_url || null,
    place_id: providerId ? item.place!.provider + ":" + providerId : item.place_id,
  });
}

export function matchesLocalSnapshot(item: ItineraryItem, expected: string) {
  // Durable operations accepted by older clients still contain a raw place ID.
  return localItemSnapshot(item) === expected || itemEditableSnapshot(item) === expected;
}
