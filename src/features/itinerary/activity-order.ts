import { orderOwnerFlightStops } from "./flight-stop-order.ts";
import type { ItineraryItem } from "@/features/itinerary/types";
import { flightEndpointParentId, flightEndpointRole } from "./flight-endpoints.ts";
import { compareCanonicalItemOrder } from "./canonical-item-order.ts";

type OrderableActivity = Pick<ItineraryItem, "id" | "sort_order" | "type"> &
  Partial<Pick<ItineraryItem, "details" | "start_time">>;

export const destinationActivityTypes = ["activity", "car_rental", "meal", "hotel"] as const;

export function isDestinationActivity(item: Pick<ItineraryItem, "type">) {
  return destinationActivityTypes.includes(item.type as (typeof destinationActivityTypes)[number]);
}

export function compareActivityOrder(left: OrderableActivity, right: OrderableActivity) {
  return compareCanonicalItemOrder(
    { ...left, order: left.sort_order },
    { ...right, order: right.sort_order },
    true,
  );
}

export function orderedMatrixItems(items: ItineraryItem[]) {
  return orderOwnerFlightStops([...items].sort(compareActivityOrder));
}

export function orderedDayActivities(items: ItineraryItem[]) {
  return orderOwnerFlightStops(
    items.filter(({ type }) => type !== "location" && type !== "note").sort(compareActivityOrder),
  );
}

/** Every legal gap for an untimed destination item, excluding the item currently being edited. */
export function itemOrderSlots(items: ItineraryItem[], itemId?: string) {
  const ordered = orderedDestinationActivities(items).filter(({ id }) => id !== itemId);
  return [null, ...ordered.filter(({ type }) => type !== "hotel").map(({ id }) => id)] as (
    string | null
  )[];
}

/** The insertion anchor used by the editor's Order step. Hotels remain the final day item. */
export function itemOrderAnchor(
  items: ItineraryItem[],
  itemId: string | undefined,
  itemType: ItineraryItem["type"],
) {
  if (!isDestinationActivity({ type: itemType })) return null;
  const ordered = orderedDestinationActivities(items);
  const existingIndex = itemId ? ordered.findIndex(({ id }) => id === itemId) : -1;
  if (existingIndex >= 0) return existingIndex === 0 ? null : ordered[existingIndex - 1].id;

  const remaining = itemId ? ordered.filter(({ id }) => id !== itemId) : ordered;
  if (itemType === "hotel")
    return remaining.filter(({ type }) => type !== "hotel").at(-1)?.id ?? null;
  const hotelIndex = remaining.findIndex(({ type }) => type === "hotel");
  const insertionIndex = hotelIndex >= 0 ? hotelIndex : remaining.length;
  return insertionIndex === 0 ? null : remaining[insertionIndex - 1].id;
}

export function orderedDestinationActivities(items: ItineraryItem[]) {
  return orderOwnerFlightStops(items.filter(isDestinationActivity).sort(compareActivityOrder));
}

export function isActivityOrderAnchor(item: ItineraryItem) {
  return (
    item.type === "hotel" ||
    (!flightEndpointRole(item) && Boolean(item.start_time || item.end_time))
  );
}

function canonicalFullOrder(items: ItineraryItem[], visibleOrder: ItineraryItem[]) {
  const legacy = items
    .filter(({ type }) => type === "location")
    .sort((left, right) => left.sort_order - right.sort_order || left.id.localeCompare(right.id));
  const remaining = [...visibleOrder];
  const fullOrder = orderOwnerFlightStops(
    items.filter(({ type }) => type !== "location").sort(compareActivityOrder),
  ).map((item) => (item.type === "note" ? item : remaining.shift()!));
  return [...legacy, ...fullOrder].map((item, sort_order) => ({ ...item, sort_order }));
}

export function canonicalActivityOrderIds(items: OrderableActivity[]) {
  const legacy = items.filter(({ type }) => type === "location").sort(compareActivityOrder);
  const visible = orderOwnerFlightStops(
    items.filter(({ type }) => type !== "location").sort(compareActivityOrder),
  );
  return [...legacy, ...visible].map(({ id }) => id);
}

export function insertActivityAtPlacement(
  items: ItineraryItem[],
  item: ItineraryItem,
  afterItemId?: string | null,
) {
  const orderedIds = insertedActivityOrderIds(
    items.filter(({ id }) => id !== item.id),
    item,
    afterItemId,
  );
  const itemsById = new Map(
    [...items.filter(({ id }) => id !== item.id), item].map((entry) => [entry.id, entry]),
  );
  return orderedIds.map((id, sort_order) => ({ ...itemsById.get(id)!, sort_order }));
}

export function insertedActivityOrderIds(
  items: OrderableActivity[],
  item: OrderableActivity,
  afterItemId?: string | null,
) {
  const legacy = items.filter(({ type }) => type === "location").sort(compareActivityOrder);
  const visible = orderOwnerFlightStops(
    items.filter(({ type }) => type !== "location").sort(compareActivityOrder),
  );
  let insertionIndex: number;

  if (item.type === "hotel") insertionIndex = visible.length;
  else if (afterItemId === null) insertionIndex = 0;
  else if (afterItemId) {
    const afterIndex = visible.findIndex(({ id }) => id === afterItemId && id !== item.id);
    insertionIndex =
      afterIndex >= 0 ? afterIndex + 1 : visible.findIndex(({ type }) => type === "hotel");
  } else insertionIndex = visible.findIndex(({ type }) => type === "hotel");

  if (insertionIndex < 0) insertionIndex = visible.length;
  const hotelIndex = visible.findIndex(({ type }) => type === "hotel");
  if (hotelIndex >= 0) insertionIndex = Math.min(insertionIndex, hotelIndex);
  visible.splice(insertionIndex, 0, item);
  return [...legacy, ...visible].map(({ id }) => id);
}

/** One range for keyboard navigation, pointer targets and the persisted permutation. */
export function activityGapBounds(remaining: ItineraryItem[], moving: ItineraryItem) {
  const hotelIndex = remaining.findIndex(({ type }) => type === "hotel");
  const maximumGap = hotelIndex >= 0 ? hotelIndex : remaining.length;
  const parentId = flightEndpointParentId(moving);
  const role = flightEndpointRole(moving);
  const siblingIndex = parentId
    ? remaining.findIndex(
        (item) =>
          flightEndpointParentId(item) === parentId &&
          flightEndpointRole(item) === (role === "departure" ? "arrival" : "departure"),
      )
    : -1;
  return {
    first: siblingIndex >= 0 && role === "arrival" ? siblingIndex + 1 : 0,
    last:
      siblingIndex >= 0 && role === "departure" ? Math.min(maximumGap, siblingIndex) : maximumGap,
  };
}

export function placeActivityAtGap(
  items: ItineraryItem[],
  movingItemId: string,
  gapIndex: number,
  allowAnchoredMove = false,
) {
  const ordered = orderedDestinationActivities(items);
  const moving = ordered.find(({ id }) => id === movingItemId);
  if (!moving || (!allowAnchoredMove && isActivityOrderAnchor(moving)))
    return canonicalActivityOrderIds(items);

  const remaining = ordered.filter(({ id }) => id !== movingItemId);
  const { first, last } = activityGapBounds(remaining, moving);
  const safeInsertion = Math.max(first, Math.min(gapIndex, last));
  remaining.splice(safeInsertion, 0, moving);
  const reorderedDestinations = [...remaining];
  const visible = orderedDayActivities(items).map((item) =>
    isDestinationActivity(item) ? reorderedDestinations.shift()! : item,
  );
  return canonicalFullOrder(items, visible).map(({ id }) => id);
}

export function sameActivityOrder(left: string[], right: string[]) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}
