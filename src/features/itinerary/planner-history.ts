import {
  difference,
  restore,
  HistoryConflict,
  type Change,
  type Direction,
} from "./history-change.ts";
import type { PlannerWorkspace } from "./types";
export { HistoryConflict, type Direction } from "./history-change.ts";

export class PlannerHistory {
  private undo: Change[] = [];
  private redo: Change[] = [];
  private listeners = new Set<() => void>();
  private grouping = false;
  private groupStart?: PlannerWorkspace;
  private replaying = false;
  private operations = new Set<string>();
  owns(id: string) {
    return this.operations.has(id);
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private notify() {
    this.listeners.forEach((listener) => listener());
  }
  available = () =>
    this.grouping ? 0 : Number(!!this.undo.length) + 2 * Number(!!this.redo.length);
  group(active: boolean) {
    this.grouping = active;
    this.groupStart = undefined;
    this.notify();
  }
  clear() {
    this.groupStart = undefined;
    this.operations.clear();
    this.undo = [];
    this.redo = [];
    this.notify();
  }
  record(before: PlannerWorkspace, after: PlannerWorkspace, operationId?: string) {
    if (operationId) this.operations.add(operationId);
    if (this.replaying) return;
    const change = difference(this.groupStart ?? before, after);
    if (this.groupStart) this.undo.pop();
    if (!change) {
      this.groupStart = undefined;
      this.notify();
      return;
    }
    if (this.grouping) this.groupStart ??= before;
    // Deleted files and calculated routes cannot be reconstructed from a local item.
    if (
      change.undo.items.some(
        (row) => row.attachments?.length && !change.redo.items.some((next) => next.id === row.id),
      ) ||
      change.undo.days.some(
        (day) =>
          day.title ||
          day.notes ||
          day.items.some((row) => row.attachments?.length) ||
          before.routePlans.some((plan) => plan.day_id === day.id),
      )
    ) {
      this.clear();
      return;
    }
    this.undo.push(structuredClone(change));
    if (this.undo.length > 50) this.undo.shift();
    this.redo = [];
    this.notify();
  }
  move(
    direction: Direction,
    current: PlannerWorkspace,
    commit: (target: PlannerWorkspace) => void,
  ) {
    const change = this[direction].at(-1);
    if (!change || this.grouping || this.replaying) return;
    const opposite = direction === "undo" ? "redo" : "undo";
    this.replaying = true;
    try {
      const target = restore(current, change[opposite], change[direction]);
      commit(target);
      this[direction].pop();
      this[opposite].push(change);
      this.notify();
    } catch (error) {
      if (error instanceof HistoryConflict) this.clear();
      throw error;
    } finally {
      this.replaying = false;
    }
  }
  // insert_variant_day_v3 allocates the new operation UUID as the day ID.
  rebindDay(previous: string, next: string) {
    for (const change of [...this.undo, ...this.redo])
      for (const side of [change.undo, change.redo]) {
        side.structure = side.structure?.map((id) => (id === previous ? next : id));
        if (side.orders[previous]) {
          side.orders[next] = side.orders[previous];
          delete side.orders[previous];
        }
        side.days = side.days.map((day) =>
          day.id === previous
            ? { ...day, id: next, items: day.items.map((row) => ({ ...row, day_id: next })) }
            : day,
        );
        side.items = side.items.map((row) =>
          row.day_id === previous ? { ...row, day_id: next } : row,
        );
      }
  }
  serialize() {
    return JSON.stringify([this.undo, this.redo, [...this.operations]]);
  }
  resume(raw: string, current: PlannerWorkspace) {
    try {
      const [past, future, operations] = JSON.parse(raw);
      if (!Array.isArray(past) || !Array.isArray(future) || past.length + future.length > 50)
        return;
      for (const direction of ["undo", "redo"] as const) {
        let workspace = current;
        for (const change of (direction === "undo" ? past : future).toReversed()) {
          workspace = restore(
            workspace,
            change[direction === "undo" ? "redo" : "undo"],
            change[direction],
          );
        }
      }
      this.operations = new Set(operations);
      this.undo = past;
      this.redo = future;
      this.notify();
    } catch (error) {
      this.clear();
      if (error instanceof HistoryConflict) throw error;
    }
  }
}
