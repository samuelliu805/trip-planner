import { journeyMode, syncJourneyStops } from "../itinerary/journey-stops.ts";
import { flightEndpointParentId } from "../itinerary/flight-endpoints.ts";
import type { PlannerDay } from "../itinerary/types.ts";
import type { GuestTripDraft } from "./schema.ts";

export function guestJourneyDay(day: PlannerDay): PlannerDay {
  const parents = new Set<string>();
  for (const item of day.items) {
    const parentId = journeyMode(item) ? item.id : flightEndpointParentId(item);
    if (parentId) parents.add(parentId);
  }
  if (!parents.size) return day;
  const updated = [...parents].reduce(syncJourneyStops, day);
  // A guest draft stores dense, non-negative positions, including newly derived stops.
  updated.items.sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
  return { ...updated, items: updated.items.map((item, sort_order) => ({ ...item, sort_order })) };
}

export function syncGuestJourneyStops(draft: GuestTripDraft): GuestTripDraft {
  return {
    ...draft,
    workspace: { ...draft.workspace, days: draft.workspace.days.map(guestJourneyDay) },
  };
}
