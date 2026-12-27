import { PlannerHistory, HistoryConflict, type Direction } from "./planner-history.ts";
import { historyIntents } from "./history-intents.ts";
import { canonicalActivityOrderIds, placeActivityAtGap } from "./activity-order.ts";

import assert from "node:assert/strict";
import { test } from "node:test";
import { isMatrixVisibleItem, endpointMode } from "./flight-endpoints.ts";
import { eligibleDayRouteItems } from "../routes/day-route-map.ts";
import { projectSyncIntent } from "./sync-operation.ts";
import { prepareSyncIntent } from "./prepare-sync-intent.ts";
import { dayIds, dayEditSnapshot, createLocalCopies } from "./structure-sync.ts";
import { itemEditableSnapshot, localItemSnapshot } from "./item-editable-snapshot.ts";
import {
  mergeConfirmedWorkspace,
  confirmVariantMetadata,
  applyConfirmedDelta,
} from "./confirmed-workspace.ts";
import type { PlannerWorkspace, ItineraryItem } from "./types.ts";
import type { PlannerSyncIntent } from "./sync-operation.ts";
import type { OutboxOperation } from "../editing/outbox.ts";
import type { OwnerAttachment } from "../attachments/schema.ts";

const trip = "00000000-0000-4000-8000-000000000001",
  variant = "00000000-0000-4000-8000-000000000002";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const attachment: OwnerAttachment = {
  id: id(90),
  publicRef: "a".repeat(64),
  byteSize: 8,
  createdAt: "2026-10-09",
  draft: false,
  durationSeconds: null,
  fileName: "test.pdf",
  height: null,
  width: null,
  includeInShare: false,
  kind: "pdf",
  mimeType: "application/pdf",
  sortOrder: 0,
  status: "ready",
  version: 1,
};

for (const full of [true, false]) {
  test(`${full ? "complete read" : "day-only ACK"} merges newer day content without restoring older structure fields`, () => {
    const original = workspace();
    original.days[1].date = "2027-02-03";
    const current = structuredClone(original);
    current.variant.days_version++;
    current.days[1].day_number = 3;
    current.days[1].date = "2027-02-04";
    current.days.splice(1, 0, {
      ...current.days[0],
      id: id(99),
      day_number: 2,
      date: "2027-02-03",
      items: [],
    });
    const incoming = structuredClone(original);
    incoming.days[1].content_version++;
    incoming.days[1].items_version++;
    incoming.days[1].title = "New day content";
    if (!full) incoming.days = [incoming.days[1]];
    const merged = applyConfirmedDelta(current, { full, operationId: id(88), workspace: incoming });
    assert.deepEqual(dayIds(merged), dayIds(current));
    assert.deepEqual(
      merged.days.map((day) => [day.day_number, day.date]),
      current.days.map((day) => [day.day_number, day.date]),
    );
    assert.equal(merged.days[2].title, "New day content");
    assert.equal(merged.days[2].content_version, incoming.days.at(-1)!.content_version);
    assert.equal(merged.variant.days_version, current.variant.days_version);
  });
}

test("a place correction reaches other days using that same place and ignores a late older read", () => {
  const current = workspace();
  const place = {
    id: id(80),
    provider: "google",
    providerPlaceId: "hotel",
    displayName: "Shared",
    latitude: 43,
    longitude: 141,
    coordinateSystem: "wgs84",
  } as const;
  current.days[0].items[0].place = place;
  current.days[0].items[0].place_id = place.id;
  current.days[1].items = [{ ...item(32, id(11)), place, place_id: place.id }, item(33, id(11))];
  const incoming = structuredClone(current);
  incoming.days = incoming.days.slice(0, 1);
  incoming.variant.content_version++;
  incoming.days[0].items[0].place!.longitude = 142;
  const delta = { full: false, operationId: id(89), workspace: incoming };
  const updated = applyConfirmedDelta(current, delta);
  assert.equal(updated.days[1].items[0].place?.longitude, 142);
  assert.equal(updated.days[1].items[1].place, current.days[1].items[1].place);
  const older = { ...current, days: current.days.slice(0, 1) };
  assert.equal(
    applyConfirmedDelta(updated, { ...delta, workspace: older }).days[1].items[0].place?.longitude,
    142,
  );
});

test("Plan metadata cannot certify unseen structure or suppress a later complete ACK", () => {
  const confirmed = workspace();
  const metadata = confirmVariantMetadata(confirmed, {
    ...confirmed.variant,
    version: confirmed.variant.version + 1,
    name: "Latest metadata",
    content_version: 50,
    days_version: 50,
    items_version: 50,
  });
  assert.equal(metadata.variant.name, "Latest metadata");
  assert.equal(metadata.variant.version, confirmed.variant.version + 1);
  for (const key of ["content_version", "days_version", "items_version"] as const)
    assert.equal(metadata.variant[key], confirmed.variant[key]);
  const updated = structuredClone(confirmed);
  updated.variant.days_version++;
  updated.variant.content_version++;
  updated.days.push({ ...updated.days[0], id: id(42), day_number: 3, items: [] });
  const persisted = mergeConfirmedWorkspace(mergeConfirmedWorkspace(metadata, updated), metadata);
  assert.equal(persisted.days.length, 3);
  assert.equal(persisted.variant.days_version, updated.variant.days_version);
  assert.equal(persisted.variant.name, "Latest metadata");
});

test("late text ACK and stale refetch cannot resurrect a deleted attachment", () => {
  const confirmed = workspace();
  confirmed.days[0].items[0] = {
    ...confirmed.days[0].items[0],
    version: 2,
    title: "B",
    attachments_version: 4,
    attachments: [],
  };
  const stale = workspace();
  stale.days[0].items[0] = {
    ...stale.days[0].items[0],
    version: 3,
    title: "C",
    attachments_version: 2,
    attachments: [attachment],
  };
  const merged = mergeConfirmedWorkspace(confirmed, stale).days[0].items[0];
  assert.equal(merged.title, "C");
  assert.equal(merged.version, 3);
  assert.equal(merged.attachments_version, 4);
  assert.deepEqual(merged.attachments, []);
});

test("a new upload ACK updates files while preserving a newer text edit", () => {
  const confirmed = workspace(),
    incoming = workspace();
  confirmed.days[0].items[0] = {
    ...confirmed.days[0].items[0],
    version: 5,
    title: "新标题",
    attachments_version: 2,
  };
  incoming.days[0].items[0] = {
    ...incoming.days[0].items[0],
    version: 1,
    attachments_version: 3,
    attachments: [attachment],
  };
  const merged = mergeConfirmedWorkspace(confirmed, incoming).days[0].items[0];
  assert.equal(merged.title, "新标题");
  assert.equal(merged.version, 5);
  assert.equal(merged.attachments_version, 3);
  assert.deepEqual(merged.attachments, [attachment]);
});
function item(n: number, dayId = id(10)): ItineraryItem {
  return {
    id: id(n),
    day_id: dayId,
    trip_id: trip,
    variant_id: variant,
    type: "activity",
    title: `item${n}`,
    details: {},
    notes: null,
    start_time: null,
    end_time: null,
    price_amount: null,
    price_currency: null,
    place_id: null,
    booking_url: null,
    schedule_kind: "none",
    schedule_text: null,
    sort_order: n,
    created_at: "2026-10-09",
    updated_at: "2026-10-09",
    version: 1,
    attachments: [],
    links: [],
  };
}
function workspace(): PlannerWorkspace {
  return {
    variant: {
      id: variant,
      trip_id: trip,
      name: "A",
      color: "#000000",
      is_primary: true,
      version: 1,
      content_version: 1,
      items_version: 1,
      days_version: 1,
    },
    routePlans: [],
    days: [10, 11].map((n, index) => ({
      id: id(n),
      variant_id: variant,
      title: null,
      notes: null,
      date: `2026-10-${10 + index}`,
      day_number: index + 1,
      version: 1,
      content_version: 1,
      items_version: 1,
      items: index === 0 ? [item(20)] : [],
    })),
  };
}
function operation(intent: PlannerSyncIntent): OutboxOperation {
  return {
    id: intent.input.operationId,
    createdAt: 1,
    resources: ["*"],
    dependsOn: [],
    attempts: 0,
    status: "queued",
    intent: JSON.parse(JSON.stringify(intent)),
  };
}

test("a later content read cannot replace newer Plan metadata or a newer route calculation", () => {
  const current = workspace(),
    incoming = workspace();
  current.variant = { ...current.variant, name: "Edited name", version: 3, content_version: 8 };
  incoming.variant = {
    ...incoming.variant,
    name: "Old name",
    version: 2,
    content_version: 9,
    items_version: 2,
  };
  current.routePlans = [
    {
      id: id(60),
      day_id: id(10),
      variant_id: variant,
      version: 2,
      calculation: { version: 4 },
    } as PlannerWorkspace["routePlans"][number],
  ];
  incoming.routePlans = [
    {
      ...current.routePlans[0],
      calculation: { version: 3 },
    } as PlannerWorkspace["routePlans"][number],
  ];
  const merged = mergeConfirmedWorkspace(current, incoming);
  assert.equal(merged.variant.name, "Edited name");
  assert.equal(merged.variant.version, 3);
  assert.equal(merged.variant.content_version, 9);
  assert.equal(merged.variant.items_version, 2);
  assert.equal(merged.routePlans[0].calculation?.version, 4);
  assert.equal(
    mergeConfirmedWorkspace(merged, {
      ...incoming,
      routePlans: [],
      variant: { ...incoming.variant, content_version: 10 },
    }).routePlans.length,
    0,
  );
});

test("insert day projects its stable identity and preserves front insertion dates", () => {
  const original = workspace();
  const intent: PlannerSyncIntent = {
    kind: "insertDay",
    beforeDays: dayIds(original),
    input: {
      tripId: trip,
      variantId: variant,
      beforeDayNumber: 1,
      expectedDaysVersion: 1,
      operationId: id(30),
      stableIdentity: true,
    },
  };
  const projected = projectSyncIntent(original, intent);
  assert.equal(projected.days[0].id, id(30));
  assert.deepEqual(
    projected.days.map((day) => day.date),
    ["2026-10-09", "2026-10-10", "2026-10-11"],
  );
  const create: PlannerSyncIntent = {
    kind: "create",
    input: {
      tripId: trip,
      variantId: variant,
      dayId: id(30),
      operationId: id(31),
      type: "activity",
      title: "New day item",
      expectedItemsVersion: 1,
    },
  };
  assert.equal(projectSyncIntent(projected, create).days[0].items[0].id, id(31));
  assert.throws(() => prepareSyncIntent(operation(create), original), /day was removed/);
  assert.equal(prepareSyncIntent(operation(create), projected).input.operationId, id(31));
});

test("structural changes conflict with foreign day additions instead of dropping them", () => {
  const original = workspace();
  const intent: PlannerSyncIntent = {
    kind: "reorderDays",
    beforeDays: dayIds(original),
    input: {
      tripId: trip,
      variantId: variant,
      operationId: id(30),
      expectedDaysVersion: 1,
      orderedDayIds: dayIds(original).reverse(),
    },
  };
  const latest = {
    ...original,
    days: [...original.days, { ...original.days[0], id: id(40), day_number: 3, items: [] }],
  };
  assert.throws(() => prepareSyncIntent(operation(intent), latest), /structure changed/);
  assert.deepEqual(
    projectSyncIntent(original, intent).days.map((day) => day.id),
    [id(11), id(10)],
  );
});

test("create then edit then delete uses the actual ACK version even for a no-op edit", () => {
  const confirmed = workspace(),
    existing = confirmed.days[0].items[0];
  const intent: PlannerSyncIntent = {
    kind: "delete",
    followsLocal: true,
    beforeItem: itemEditableSnapshot(existing),
    input: {
      id: existing.id,
      tripId: trip,
      variantId: variant,
      operationId: id(30),
      expectedVersion: 3,
      expectedItemsVersion: 1,
    },
  };
  const wire = prepareSyncIntent(operation(intent), confirmed);
  assert.equal(wire.kind, "delete");
  if (wire.kind === "delete") assert.equal(wire.input.expectedVersion, 1);
  const latest = structuredClone(confirmed);
  latest.days[0].items[0].notes = "Someone else's note";
  assert.throws(() => prepareSyncIntent(operation(intent), latest), /changed elsewhere/);
});

test("copy identities survive subsequent editing, and replacement does not remove unrelated items", () => {
  const confirmed = workspace(),
    source = confirmed.days[0].items[0];
  const input = {
    tripId: trip,
    variantId: variant,
    targetDayId: id(11),
    operationId: id(30),
    expectedItemsVersion: 1,
    sourceItemIds: [source.id],
    sourceVersions: [1],
    copiedItemIds: [id(31)],
    replaceTargetItemIds: [],
    replaceTargetVersions: [],
  };
  const copiedItems = createLocalCopies(input, [source]);
  assert.equal(copiedItems[0].id, id(31));
  assert.deepEqual(copiedItems[0].attachments, []);
  const copy: PlannerSyncIntent = {
    kind: "copy",
    input,
    sources: [source],
    replacements: [],
    copiedItems,
  };
  const projected = projectSyncIntent(confirmed, copy);
  const edit: PlannerSyncIntent = {
    kind: "update",
    input: {
      tripId: trip,
      variantId: variant,
      dayId: id(11),
      id: id(31),
      operationId: id(32),
      type: "activity",
      title: "Copied B",
      expectedVersion: 1,
      expectedItemsVersion: 1,
    },
  };
  assert.equal(projectSyncIntent(projected, edit).days[1].items[0].title, "Copied B");
  const foreign = structuredClone(confirmed);
  foreign.days[0].items[0].title = "Foreign edit";
  assert.throws(() => prepareSyncIntent(operation(copy), foreign), /copied or replaced/);
});

test("day deletion rebases only the exact confirmed local content", () => {
  const confirmed = workspace(),
    day = confirmed.days[0];
  const intent: PlannerSyncIntent = {
    kind: "removeDay",
    beforeDays: dayIds(confirmed),
    followsLocal: true,
    beforeDay: dayEditSnapshot(confirmed, day.id),
    input: {
      tripId: trip,
      variantId: variant,
      dayId: day.id,
      operationId: id(30),
      expectedVersion: 2,
      expectedContentVersion: 2,
      expectedDaysVersion: 1,
    },
  };
  const latest = structuredClone(confirmed);
  latest.days[0].content_version = 3;
  const wire = prepareSyncIntent(operation(intent), latest);
  if (wire.kind === "removeDay") assert.equal(wire.input.expectedContentVersion, 3);
  latest.days[0].items.push(item(21));
  assert.throws(() => prepareSyncIntent(operation(intent), latest), /edited elsewhere/);
});

test("stale day reads preserve collection positions while newer item text may still merge", () => {
  const current = workspace(),
    incoming = workspace();
  current.days[0].items_version = 5;
  incoming.days[0].items_version = 3;
  current.days[0].items[0].sort_order = 0;
  incoming.days[0].items[0].sort_order = 7;
  incoming.days[0].items[0].version = 2;
  incoming.days[0].items[0].title = "newer text";
  const result = mergeConfirmedWorkspace(current, incoming).days[0].items[0];
  assert.equal(result.title, "newer text");
  assert.equal(result.version, 2);
  assert.equal(result.sort_order, 0, "position follows the highest collection version");
  current.days[0].items[0] = result;
  incoming.days[0].items_version = 6;
  incoming.days[0].items[0].version = 1;
  incoming.days[0].items[0].title = "older text";
  const reordered = mergeConfirmedWorkspace(current, incoming).days[0].items[0];
  assert.equal(reordered.title, "newer text");
  assert.equal(reordered.version, 2);
  assert.equal(reordered.sort_order, 7, "a newer collection still advances position");
});

test("equal collection versions keep the fresher day order and place, in either merge direction", () => {
  const older = workspace();
  const newer = structuredClone(older);
  newer.days[0].content_version++;
  const updated = newer.days[0].items[0];
  updated.sort_order = 0;
  updated.place = {
    id: id(500),
    displayName: "Town",
    localityName: "Town",
  } as ItineraryItem["place"];
  for (const [a, b] of [
    [older, newer],
    [newer, older],
  ]) {
    const result = mergeConfirmedWorkspace(a, b).days[0].items[0];
    assert.equal(result.sort_order, 0);
    assert.equal(result.place?.localityName, "Town");
  }
});

test("accepted item updates project the same canonical positions as their frozen RPC", () => {
  const initial = workspace();
  initial.days[0].items.push({ ...item(22), type: "hotel", sort_order: 1 });
  const intent = {
    kind: "update",
    input: {
      tripId: trip,
      variantId: variant,
      dayId: initial.days[0].id,
      id: initial.days[0].items[0].id,
      type: "activity",
      title: "updated",
      operationId: id(99),
      expectedVersion: 1,
      expectedItemsVersion: 1,
    },
  } as PlannerSyncIntent;
  const wire = prepareSyncIntent(operation(intent), initial);
  assert.equal(wire.kind, "update");
  if (wire.kind !== "update") return;
  const projected = projectSyncIntent(initial, intent);
  assert.deepEqual(
    projected.days[0].items.map((row) => [row.id, row.sort_order]),
    wire.input.orderedItemIds?.map((id, position) => [id, position]),
  );
  assert.deepEqual(
    initial.days[0].items.map((row) => row.sort_order),
    [20, 1],
  );
});

test("a no-op update keeps the existing collection positions", () => {
  const initial = workspace();
  const existing = initial.days[0].items[0];
  const next = projectSyncIntent(initial, {
    kind: "update",
    input: {
      tripId: trip,
      variantId: variant,
      dayId: existing.day_id,
      id: existing.id,
      type: existing.type,
      title: existing.title,
      expectedVersion: 1,
      expectedItemsVersion: 1,
      operationId: id(99),
    },
  });
  assert.equal(next.days[0].items[0].sort_order, 20);
  assert.equal(itemEditableSnapshot(next.days[0].items[0]), itemEditableSnapshot(existing));
});

test("a saved journey immediately projects editable stops and keeps their identities through both endpoint edits", () => {
  const original = workspace();
  const day = original.days[0];
  const parent = id(91);
  const place = (displayName: string, longitude: number) => ({
    displayName,
    longitude,
    latitude: 35,
    provider: "google" as const,
    providerPlaceId: displayName,
    coordinateSystem: "wgs84" as const,
  });
  const first = place("Old airport", 10);
  const details = {
    mode: "flight" as const,
    origin: first.displayName,
    originPlace: first,
    destination: "East",
    departureTime: "06:30",
    arrivalTime: "08:00",
    departureDate: "2027-01-01",
    arrivalDate: "2027-01-02",
  };
  const input = {
    dayId: day.id,
    tripId: trip,
    variantId: variant,
    operationId: parent,
    expectedItemsVersion: day.items_version,
    type: "transport" as const,
    title: "Journey",
  };
  const created = projectSyncIntent(original, { kind: "create", input: { ...input, details } });
  const fromId = "f4b0de9b-f867-5f58-8033-d7355671fdcb";
  const toId = "904cddf1-e270-5e67-a1bb-b2f330bb1587";
  const row = (state: PlannerWorkspace, rowId: string) =>
    state.days[0].items.find((item) => item.id === rowId)!;
  assert.equal(row(created, fromId).place?.longitude, 10);
  assert.equal(row(created, toId).title, "East");
  const edit = (
    before: PlannerWorkspace,
    nextDetails: NonNullable<import("./item-schema").UpdateItineraryItemInput["details"]>,
  ) =>
    projectSyncIntent(before, {
      kind: "update",
      input: { ...input, id: parent, expectedVersion: 1, details: nextDetails },
    });
  for (const mode of ["bus", "ferry", "tram", "shuttle", "cable_car", "other"] as const) {
    const journey = projectSyncIntent(original, {
      kind: "create",
      input: { ...input, details: { ...details, mode, destinationPlace: place("East", 15) } },
    });
    assert.equal(endpointMode(row(journey, fromId)), "transport");
    assert.equal(endpointMode(row(journey, toId)), "transport");
    assert.equal(journey.days[0].items.filter(isMatrixVisibleItem).length, day.items.length + 1);
    const routed = eligibleDayRouteItems(journey.days[0]).map((item) => item.id);
    assert.ok(routed.includes(fromId) && routed.indexOf(toId) > routed.indexOf(fromId));
    for (const [id, position] of [
      [fromId, 100],
      [toId, 0],
    ] as const) {
      const order = placeActivityAtGap(journey.days[0].items, id, position);
      assert.ok(order.indexOf(fromId) < order.indexOf(toId));
    }
    const replaced = edit(journey, {
      ...details,
      mode,
      origin: "Harbor",
      originPlace: place("Harbor", 35),
    });
    assert.equal(row(replaced, fromId).place?.longitude, 35);
    assert.equal(row(replaced, toId).title, "East");
  }
  const west = place("West station", 20);
  const next = { ...details, mode: "train", origin: west.displayName, originPlace: west };
  const one = edit(created, next);
  assert.equal(row(one, fromId).place?.longitude, 20);
  assert.equal(row(one, toId).title, "East");
  const both = edit(one, {
    ...next,
    origin: "Central",
    originPlace: null,
    destination: "North",
    destinationPlace: place("North", 30),
    ideaSegments: [{ origin: "Old airport", originPlace: first }],
  });
  assert.equal(row(both, fromId).title, "Central");
  assert.equal(row(both, fromId).place, null);
  assert.equal(row(both, toId).place?.longitude, 30);
  assert.equal(both.days[0].items.length, day.items.length + 3);
  const cleared = edit(both, { ...next, origin: null, originPlace: null });
  assert.equal(row(cleared, fromId), undefined);
  assert.equal(row(cleared, toId).title, "East");
  assert.equal(edit(cleared, { mode: "walk" }).days[0].items.length, day.items.length + 1);
});

function historyFixture(initial = workspace()) {
  const history = new PlannerHistory();
  let current = initial;
  const sent: PlannerSyncIntent[] = [];
  const change = (update: (next: PlannerWorkspace) => void) => {
    const next = structuredClone(current);
    update(next);
    history.record(current, next);
    current = next;
  };
  function move(direction: Direction) {
    history.move(direction, current, (target) => {
      const { intents, rebound } = historyIntents(current, target);
      for (const intent of intents) {
        const before = current;
        current = projectSyncIntent(current, intent);
        history.record(before, current, intent.input.operationId);
        sent.push(intent);
      }
      if (rebound) history.rebindDay(...rebound);
    });
  }
  return {
    history,
    sent,
    change,
    move,
    current: () => current,
    order: () => canonicalActivityOrderIds(current.days[0].items),
  };
}

test("owner undo/redo replays create, edit and delete with stable row IDs and fresh operation IDs", () => {
  const f = historyFixture();
  f.change((w) =>
    w.days[0].items.push({
      ...item(21),
      type: "car_rental",
      details: { action: "pickup" },
      price_amount: 90,
      price_currency: "USD",
    }),
  );
  f.change((w) => {
    w.days[0].items[1].notes = "At the airport";
  });
  f.change((w) => {
    w.days[0].items.pop();
  });
  f.move("undo");
  assert.equal(f.current().days[0].items[1].notes, "At the airport");
  f.move("undo");
  assert.equal(f.current().days[0].items[1].notes, null);
  f.move("undo");
  assert.deepEqual(f.order(), [id(20)]);
  assert.equal(f.history.available(), 2);
  f.move("undo");
  f.move("redo");
  assert.equal(f.current().days[0].items[1].price_amount, 90);
  f.move("redo");
  f.move("redo");
  assert.deepEqual(f.order(), [id(20)]);
  assert.equal(f.history.available(), 1);
  assert.deepEqual(
    f.sent.map((i) => i.kind),
    ["create", "update", "delete", "create", "update", "delete"],
  );
  assert.equal(new Set(f.sent.map((i) => i.input.operationId)).size, 6);
  const wire = prepareSyncIntent(operation(f.sent[0]), workspace());
  assert.ok(wire.kind === "create");
  assert.equal(wire.input.restoreItemId, id(21));
  assert.deepEqual(wire.input.orderedItemIds, [id(20), id(21)]);
});

test("a real new edit drops the whole redo branch, a no-op and a failed commit do not", () => {
  const f = historyFixture();
  f.change((w) => {
    w.days[0].items[0].title = "B";
  });
  f.change((w) => {
    w.days[0].items[0].title = "C";
  });
  f.move("undo");
  f.move("undo");
  f.change((w) => {
    w.days[0].items[0].version++;
  });
  assert.throws(
    () =>
      f.history.move("redo", f.current(), () => {
        throw new Error("quota");
      }),
    /quota/,
  );
  assert.equal(f.history.available(), 2);
  f.change((w) => {
    w.days[0].items[0].notes = "new branch";
  });
  assert.equal(f.history.available(), 1);
  f.move("redo");
  assert.equal(f.sent.length, 2);
});

test("refresh ignores server-generated identities and unrelated edits, retaining undo and redo", () => {
  const f = historyFixture();
  f.change((w) =>
    Object.assign(w.days[0].items[0], {
      start_time: "12:34",
      place: { provider: "google", providerPlaceId: "hokkaido", id: id(20) },
      links: [{ id: "temporary", label: "link", url: "https://example.org" }],
      booking_url: "https://example.org",
    }),
  );
  f.change((w) => {
    w.days[1].items.push(item(31, id(11)));
  });
  f.move("undo");
  const server = structuredClone(f.current());
  const row = server.days[0].items[0];
  row.version = 17;
  row.start_time = "12:34:00";
  row.place!.id = row.place_id = id(73);
  row.links![0].id = id(88);
  row.attachments = [attachment];
  server.days[0].items.push(item(44));
  server.variant.content_version++;
  const restored = new PlannerHistory();
  restored.resume(f.history.serialize(), server);
  assert.equal(restored.available(), 3);
  restored.move("undo", server, (target) => {
    assert.equal(target.days[0].items[0].version, 17);
    assert.equal(target.days[0].items[0].start_time, null);
    assert.deepEqual(target.days[0].items[0].attachments, [attachment]);
    assert.equal(target.days[0].items[1].id, id(44));
  });
});

test("a conflict deep in history clears both directions on refresh without writing", () => {
  const f = historyFixture();
  f.change((w) => {
    w.days[0].items[0].title = "B";
  });
  f.change((w) => {
    w.days[1].items.push(item(31, id(11)));
  });
  f.change((w) => {
    w.days[1].items[0].notes = "changed";
  });
  f.move("undo");
  const server = structuredClone(f.current());
  server.days[0].items[0].title = "remote";
  assert.throws(() => f.history.resume(f.history.serialize(), server), HistoryConflict);
  assert.equal(f.history.available(), 0);
  assert.equal(server.days[0].items[0].title, "remote");
  assert.doesNotThrow(() => f.history.resume("{broken", server));
});

test("undo uses current revisions and preserves unrelated text while restoring rental order", () => {
  const initial = workspace();
  initial.days[0].items.push(
    { ...item(21), type: "car_rental", details: { action: "return" } },
    item(22),
  );
  const f = historyFixture(initial);
  f.change((w) => {
    w.days[0].items[1].sort_order = 1;
  });
  f.current().days[0].items[2].title = "edited elsewhere";
  f.current().days[0].items_version = 18;
  f.move("undo");
  assert.deepEqual(f.order(), [id(20), id(21), id(22)]);
  assert.equal(f.sent[0].kind, "reorder");
  assert.ok(f.sent[0].kind === "reorder" && f.sent[0].input.expectedItemsVersion === 18);
  assert.equal(f.current().days[0].items[2].title, "edited elsewhere");
  f.move("redo");
  assert.deepEqual(f.order(), [id(21), id(20), id(22)]);
  f.current().days[0].items[2].sort_order = -1;
  assert.throws(() => f.move("undo"), HistoryConflict);
  assert.equal(f.history.available(), 0);
  assert.equal(f.sent.length, 2);
});

test("one multi-day paste/replacement is one step, including clearing and re-creating multiple items", () => {
  const f = historyFixture();
  f.history.group(true);
  f.change((w) => {
    w.days[0].items = [item(22), item(23)];
  });
  f.change((w) => {
    w.days[1].items = [item(24, id(11))];
  });
  f.history.group(false);
  f.move("undo");
  assert.equal(f.history.available(), 2);
  assert.deepEqual(f.order(), [id(20)]);
  assert.equal(f.current().days[1].items.length, 0);
  f.move("redo");
  assert.deepEqual(f.order(), [id(22), id(23)]);
  assert.equal(f.current().days[1].items[0].id, id(24));
});

test("restoring a removed day rebinds older edits to its new ID and supports repeated redo", () => {
  const f = historyFixture();
  f.change((w) => {
    w.days[0].items[0].title = "New name";
  });
  f.change((w) => {
    w.days.shift();
    w.days[0].day_number = 1;
  });
  f.move("undo");
  assert.notEqual(f.current().days[0].id, id(10));
  assert.equal(f.current().days[0].items[0].day_id, f.current().days[0].id);
  f.move("undo");
  assert.equal(f.current().days[0].items[0].title, "item20");
  f.move("redo");
  f.move("redo");
  assert.deepEqual(dayIds(f.current()), [id(11)]);
  f.move("undo");
  assert.equal(f.current().days[0].items[0].title, "New name");
});

test("undoing an inserted day never silently deletes someone else's edits", () => {
  const f = historyFixture();
  f.change((w) => {
    w.days.push({ ...w.days[1], id: id(12), day_number: 3 });
  });
  f.current().days[2].items.push(item(32, id(12)));
  assert.throws(() => f.move("undo"), HistoryConflict);
  assert.equal(f.sent.length, 0);
});

test("an undo queued before a provider place receives its server ID rebases only that same place", () => {
  const original = workspace(),
    saved = structuredClone(original);
  const pending = original.days[0].items[0],
    row = saved.days[0].items[0];
  const place = {
    provider: "google",
    providerPlaceId: "rental-airport",
    displayName: "Airport",
    latitude: 44,
    longitude: 143,
    coordinateSystem: "wgs84",
  } as const;
  pending.place = { ...place, id: pending.id };
  row.place_id = id(109);
  row.place = { ...place, id: row.place_id };
  row.version = 6;
  const intent: PlannerSyncIntent = {
    kind: "delete",
    followsLocal: true,
    beforeItem: localItemSnapshot(pending),
    input: {
      id: row.id,
      operationId: id(99),
      expectedItemsVersion: 1,
      expectedVersion: 1,
      tripId: trip,
      variantId: variant,
    },
  };
  const prepared = prepareSyncIntent(operation(intent), saved);
  assert.ok(prepared.kind === "delete" && prepared.input.expectedVersion === 6);
  row.place.longitude = 143.5;
  assert.notEqual(localItemSnapshot(row), localItemSnapshot(pending));
  assert.throws(() => prepareSyncIntent(operation(intent), saved), /changed elsewhere/);
  row.place.longitude = 143;
  row.place.providerPlaceId = "different";
  assert.throws(() => prepareSyncIntent(operation(intent), saved), /changed elsewhere/);
});
