import { canonicalActivityOrderIds, sameActivityOrder } from "./activity-order.ts";
import { flightEndpointRole } from "./flight-endpoints.ts";
import { createItineraryItemSchema, updateItineraryItemSchema } from "./item-schema.ts";
import { sameFields } from "./history-change.ts";
import { dayIds } from "./structure-sync.ts";
import { projectSyncIntent, type PlannerSyncIntent } from "./sync-operation.ts";
import type { PlannerWorkspace } from "./types";

// Construct and validate the complete replay before accepting any writes.
// All writes use the same outbox, authorization and revision checks as normal edits.
export function historyIntents(current: PlannerWorkspace, target: PlannerWorkspace) {
  const intents: PlannerSyncIntent[] = [];
  const { id: variantId, trip_id: tripId } = current.variant;
  const operation = () => ({ tripId, variantId, operationId: crypto.randomUUID() });
  function add(intent: PlannerSyncIntent) {
    intents.push(intent);
    current = projectSyncIntent(current, intent);
  }
  let rebound: [string, string] | undefined;
  const previous = dayIds(current),
    next = dayIds(target);
  const expectedDaysVersion = current.variant.days_version;
  const removed = current.days.find((day) => !next.includes(day.id));
  const inserted = target.days.find((day) => !previous.includes(day.id));
  if (removed) {
    add({
      kind: "removeDay",
      input: {
        ...operation(),
        expectedDaysVersion,
        dayId: removed.id,
        expectedVersion: removed.version,
        expectedContentVersion: removed.content_version,
      },
    });
  } else if (inserted) {
    const input = { ...operation(), expectedDaysVersion, beforeDayNumber: inserted.day_number };
    add({ kind: "insertDay", input });
    rebound = [inserted.id, input.operationId];
  } else if (!sameActivityOrder(previous, next)) {
    add({
      kind: "reorderDays",
      input: { ...operation(), expectedDaysVersion, orderedDayIds: next },
    });
  }
  // One collection mutation across all affected days keeps the expected
  // variant version valid for a multi-day fill or paste.
  const targetIds = new Set(target.days.flatMap((day) => day.items.map((row) => row.id)));
  const deleted = current.days
    .flatMap((day) => day.items)
    .filter((row) => !flightEndpointRole(row) && !targetIds.has(row.id));
  if (deleted.length > 1)
    add({
      kind: "clear",
      input: {
        ...operation(),
        itemIds: deleted.map((row) => row.id),
        itemVersions: deleted.map((row) => row.version),
        expectedItemsVersion: current.variant.items_version,
      },
    });
  else if (deleted.length)
    add({
      kind: "delete",
      input: {
        ...operation(),
        id: deleted[0].id,
        expectedVersion: deleted[0].version,
        expectedItemsVersion: current.days.find((day) => day.id === deleted[0].day_id)!
          .items_version,
      },
    });
  for (const desired of target.days) {
    const dayId = rebound && desired.id === rebound[0] ? rebound[1] : desired.id;
    const day = () => current.days.find((row) => row.id === dayId)!;
    if (day().items === desired.items) continue;
    const ordered = canonicalActivityOrderIds(desired.items);
    const wanted = new Map(desired.items.map((item) => [item.id, item]));
    for (const [index, id] of ordered.entries()) {
      const row = wanted.get(id)!;
      if (flightEndpointRole(row)) continue;
      const existing = day().items.find((entry) => entry.id === id);
      if (existing && sameFields(existing, row)) continue;
      const values = {
        ...operation(),
        dayId,
        expectedItemsVersion: day().items_version,
        type: row.type,
        title: row.title,
        details: row.details,
        notes: row.notes,
        startTime: row.start_time?.slice(0, 5) ?? null,
        endTime: row.end_time?.slice(0, 5) ?? null,
        links: row.links?.length ? row.links.map(({ label, url }) => ({ label, url })) : undefined,
        bookingUrl: row.booking_url,
        priceAmount: row.price_amount,
        priceCurrency: row.price_currency,
        placeId: row.place_id,
        placeSnapshot: row.place?.providerPlaceId ? row.place : undefined,
      };
      if (existing)
        add({
          kind: "update",
          input: updateItineraryItemSchema.parse({
            ...values,
            id,
            expectedVersion: existing.version,
            links: values.links ?? (row.booking_url ? undefined : []),
          }),
        });
      else
        add({
          kind: "create",
          input: createItineraryItemSchema.parse({
            ...values,
            restoreItemId: id,
            insertAfterItemId: ordered[index - 1] ?? null,
          }),
        });
    }
    const projected = canonicalActivityOrderIds(day().items);
    if (!sameActivityOrder(ordered, projected)) {
      if (ordered.length !== projected.length || ordered.some((id) => !projected.includes(id)))
        throw new Error("Cannot restore generated stops.");
      add({
        kind: "reorder",
        input: {
          ...operation(),
          dayId,
          expectedItemsVersion: day().items_version,
          items: ordered.map((id, sortOrder) => ({ id, sortOrder })),
        },
      });
    }
  }
  return { intents, rebound };
}
