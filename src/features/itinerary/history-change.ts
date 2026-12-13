import { canonicalActivityOrderIds, sameActivityOrder } from "./activity-order.ts";
import { flightEndpointRole } from "./flight-endpoints.ts";
import { localItemSnapshot } from "./item-editable-snapshot.ts";
import { dayIds } from "./structure-sync.ts";
import type { ItineraryItem, PlannerDay, PlannerWorkspace } from "./types";

export type Direction = "undo" | "redo";
export class HistoryConflict extends Error {}
type Side = {
  structure?: string[];
  days: PlannerDay[];
  items: ItineraryItem[];
  orders: Record<string, string[]>;
};
export type Change = { undo: Side; redo: Side };

function byId<T extends { id: string }>(rows: T[]) {
  return new Map(rows.map((row) => [row.id, row]));
}

// Server acknowledgements assign place/link IDs, round-trip times as HH:mm:ss,
// and bump revisions. Only compare editable values, never those bookkeeping fields.
export function sameFields(a: ItineraryItem, b: ItineraryItem) {
  return (
    a === b ||
    Boolean(flightEndpointRole(a) && flightEndpointRole(b)) ||
    localItemSnapshot(a) === localItemSnapshot(b)
  );
}

export function difference(before: PlannerWorkspace, after: PlannerWorkspace): Change | null {
  const left = byId(before.days);
  const right = byId(after.days);
  const undo: Side = { days: [], items: [], orders: {} };
  const redo: Side = { days: [], items: [], orders: {} };
  const oldIds = dayIds(before),
    newIds = dayIds(after);
  if (!sameActivityOrder(oldIds, newIds)) {
    undo.structure = oldIds;
    redo.structure = newIds;
  }
  for (const id of new Set([...oldIds, ...newIds])) {
    const a = left.get(id),
      b = right.get(id);
    if (!a || !b) {
      if (a) undo.days.push(a);
      if (b) redo.days.push(b);
      continue;
    }
    if (a.items === b.items) continue;
    const oldItems = byId(a.items),
      newItems = byId(b.items);
    for (const key of new Set([...oldItems.keys(), ...newItems.keys()])) {
      const old = oldItems.get(key),
        next = newItems.get(key);
      if (old && next && sameFields(old, next)) continue;
      if (old) undo.items.push(old);
      if (next) redo.items.push(next);
    }
    const previous = canonicalActivityOrderIds(a.items),
      current = canonicalActivityOrderIds(b.items);
    if (!sameActivityOrder(previous, current)) {
      undo.orders[id] = previous;
      redo.orders[id] = current;
    }
  }
  return undo.structure || undo.items.length || redo.items.length || Object.keys(undo.orders).length
    ? { undo, redo }
    : null;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new HistoryConflict();
}

// Keep unrelated rows and their latest revisions. A new row in the same day
// retains its slot when the recorded rows move around it.
export function restore(workspace: PlannerWorkspace, from: Side, to: Side): PlannerWorkspace {
  const days = byId(workspace.days);
  const items = byId(workspace.days.flatMap((day) => day.items));
  const expected = byId(from.items),
    desired = byId(to.items);
  if (from.structure) check(sameActivityOrder(dayIds(workspace), from.structure));
  for (const old of from.days) {
    const day = days.get(old.id);
    check(
      day &&
        day.title === old.title &&
        day.notes === old.notes &&
        day.items.length === old.items.length,
    );
    check(old.items.every((item) => items.has(item.id) && sameFields(item, items.get(item.id)!)));
    check(!day.items.some((item) => item.attachments?.length));
    check(!workspace.routePlans.some((plan) => plan.day_id === old.id));
    days.delete(old.id);
  }
  for (const day of to.days) days.set(day.id, day);
  for (const item of from.items) {
    const current = items.get(item.id);
    check(current && sameFields(item, current));
    if (!desired.has(item.id) && current.attachments?.length)
      throw new Error("Cannot restore files.");
  }
  for (const item of to.items) {
    check(days.has(item.day_id) && (expected.has(item.id) || !items.has(item.id)));
  }
  for (const id of new Set([
    ...Object.keys(from.orders),
    ...to.items.map((row) => row.day_id),
    ...from.items.map((row) => row.day_id),
  ])) {
    const day = days.get(id);
    check(day);
    const rows = byId(day.items);
    for (const key of expected.keys()) rows.delete(key);
    for (const item of to.items.filter((row) => row.day_id === id)) {
      const current = items.get(item.id);
      rows.set(
        item.id,
        current
          ? {
              ...item,
              version: current.version,
              attachments: current.attachments,
              attachments_version: current.attachments_version,
              sort_order: current.sort_order,
            }
          : item,
      );
    }
    let order = canonicalActivityOrderIds(day.items);
    const old = from.orders[id],
      next = to.orders[id];
    if (old && next) {
      const recorded = new Set(old);
      const retained = new Set(next);
      const common = old.filter((key) => retained.has(key));
      if (
        !sameActivityOrder(
          common,
          next.filter((key) => recorded.has(key)),
        )
      ) {
        check(
          sameActivityOrder(
            order.filter((key) => recorded.has(key)),
            old.filter((key) => items.has(key)),
          ),
        );
        const replacement = next.filter((key) => recorded.has(key) && rows.has(key));
        order = order.map((key) =>
          recorded.has(key) && retained.has(key) ? replacement.shift()! : key,
        );
      }
      order = order.filter((key) => rows.has(key));
      // Insert missing rows immediately before their next surviving neighbour.
      let anchor = order.length;
      for (const key of next.toReversed()) {
        if (!rows.has(key)) continue;
        const index = order.indexOf(key);
        if (index >= 0) anchor = index;
        else order.splice(anchor, 0, key);
      }
    }
    days.set(id, {
      ...day,
      items: order.map((key, sort_order) => ({ ...rows.get(key)!, sort_order })),
    });
  }
  return {
    ...workspace,
    days: (to.structure ?? dayIds(workspace)).map((id, index) => ({
      ...days.get(id)!,
      day_number: index + 1,
    })),
  };
}
