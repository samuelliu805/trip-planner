"use client";
import type { QueryClient } from "@tanstack/react-query";
import { DurableOutbox, SyncFailure, type OutboxOperation } from "../editing/outbox";
import { browserResourceLock } from "../editing/browser-resource-lock";
import { registerSyncQueue, subscribeSync, tripSyncQueues } from "../editing/sync-registry";
import { isAccountActive, registerAccountQueue } from "../editing/account-runtime";
import { hasScopeReceipt } from "../editing/dependency-receipts";
import { plannerQueryKey } from "../itinerary/planner-query";
import { retryTransientRead } from "../../platform/transient-read";
import { workspaceReadRecovery } from "../itinerary/resume-workspace-reads";
import { loadPlannerWorkspace } from "../itinerary/actions";
import { findPlannerRuntime, ownedPlannerRuntime } from "../itinerary/planner-runtime-owner";
import type { PlannerWorkspace } from "../itinerary/types";
import {
  saveDayRoutePlan,
  calculateDayRoute,
  clearDayRoutePlan,
  calculateOverviewRoute,
} from "./actions";
import { enqueueRouteTask, routeRequest } from "./route-task-queue";
import { optimisticPlan, replacePlan } from "./route-cache";
import { routeTaskSchema, routePlanSnapshot, type RouteTaskIntent } from "./route-task-intent";
import type { DayRoutePlan } from "./types";
import type { OverviewTaskResult } from "./overview-results";

type Checkpoint = {
  plans: Record<string, DayRoutePlan | null>;
  saved: Record<string, DayRoutePlan>;
  overview: OverviewTaskResult[];
};
const json = (value: unknown): OutboxOperation["intent"] => JSON.parse(JSON.stringify(value));
export const overviewTaskKey = (scope: string[]) => ["overview-route-results", ...scope];

/** Explicit route requests survive their editor. Paid requests never retry automatically. */
export class RouteTaskRuntime {
  readonly queue: DurableOutbox;
  private checkpointKey: string;
  private confirmed: Checkpoint = { plans: {}, saved: {}, overview: [] };
  constructor(
    readonly scope: string[],
    private client: QueryClient,
    private storage: Storage,
  ) {
    this.checkpointKey = `trip-planner:route-baseline:v1:${JSON.stringify(scope)}`;
    this.reloadCheckpoint();
    this.queue = new DurableOutbox(
      `trip-planner:route-outbox:v1:${JSON.stringify(scope)}`,
      storage,
      (op) => this.prepare(op),
      (wire) => this.send(wire as unknown as RouteTaskIntent),
      (op) => this.ack(op),
      () => navigator.onLine,
      browserResourceLock,
      (value) => {
        routeTaskSchema.parse(value);
      },
      (id) => this.parentComplete(id),
    );
    this.queue.requireManualReplay(
      "This calculation was interrupted. Review the saved configuration and retry explicitly.",
    );
    this.queue.subscribe(() => this.publish());
    registerSyncQueue({ scope, queue: this.queue });
    subscribeSync(() => {
      void this.queue.pump();
      if (
        this.queue.operations.some(
          (op) =>
            (op.status === "failed" || op.status === "conflict") && this.confirmed.saved[op.id],
        )
      )
        setTimeout(() => this.retireInvalidatedCalculations(), 0);
    });
    const resumeReads = workspaceReadRecovery(this.queue, (op) => this.ack(op));
    registerAccountQueue(scope[1], (enabled) => {
      if (enabled) {
        this.reloadCheckpoint();
        this.queue.reload();
      }
      this.queue.setEnabled(enabled);
      this.publish();
      if (enabled) resumeReads();
    });
  }
  // A location correction can finish while a calculation is in flight.
  // Only retire the obsolete calculation after the database confirms the
  // saved configuration and a newer invalidation. Keep every unsaved edit.
  private retireInvalidatedCalculations() {
    if (!this.queue.isEnabled || this.queue.storageError) return;
    const owner = findPlannerRuntime(this.scope);
    if (!owner) return;
    for (const op of this.queue.operations) {
      const saved = this.confirmed.saved[op.id];
      if (!saved || op.ack || (op.status !== "failed" && op.status !== "conflict")) continue;
      const latest = owner.project().routePlans.find((plan) => plan.id === saved.id);
      if (
        !latest ||
        latest.version !== saved.version ||
        latest.calculation?.config_signature !== "stale-place" ||
        latest.calculation.version <= (saved.calculation?.version ?? 0) ||
        routePlanSnapshot(latest) !== routePlanSnapshot(saved) ||
        this.queue.dependentBranch(op.id).length !== 1
      )
        continue;
      try {
        this.queue.archiveBranch(op.id);
        owner.publish();
        this.publish();
      } catch {
        // Contested storage retains the recoverable operation for explicit resolution.
      }
    }
  }
  private parentComplete(id: string) {
    if (hasScopeReceipt(this.storage, this.scope, id)) return true;
    return tripSyncQueues(this.scope)
      .filter((entry) => entry.queue !== this.queue)
      .some(
        ({ queue }) =>
          queue.operations.some((op) => op.id === id && op.status === "acknowledged") ||
          this.storage.getItem(`${queue.prefix}-receipt:${id}`) === "1",
      );
  }
  private reloadCheckpoint() {
    const stored = JSON.parse(
      this.storage.getItem(this.checkpointKey) ?? "null",
    ) as Checkpoint | null;
    if (stored) {
      if (!stored.plans || !stored.saved || !Array.isArray(stored.overview))
        throw new Error("The saved route results could not be recovered.");
      this.confirmed = stored;
    }
  }
  private saveCheckpoint() {
    this.storage.setItem(this.checkpointKey, JSON.stringify(this.confirmed));
  }
  private async checkpoint(update: (checkpoint: Checkpoint) => void) {
    const write = async () => {
      this.reloadCheckpoint();
      update(this.confirmed);
      this.saveCheckpoint();
    };
    if (navigator.locks) await navigator.locks.request(this.checkpointKey, write);
    else await write();
  }
  accept(intent: RouteTaskIntent) {
    routeTaskSchema.parse(intent);
    const dayId = "dayId" in intent.input ? intent.input.dayId : undefined;
    const workspace = this.client.getQueryData<PlannerWorkspace>(
      plannerQueryKey(this.scope[2], this.scope[3]),
    );
    this.reloadCheckpoint();
    if (dayId && !this.queue.operations.some((op) => op.resources.includes(dayId))) {
      this.confirmed.plans[dayId] =
        workspace?.routePlans.find((plan) => plan.day_id === dayId) ?? null;
      this.saveCheckpoint();
    }
    enqueueRouteTask(this.queue, this.scope, workspace, intent, this.confirmed.saved);
  }
  async reloadConflict(id: string) {
    const loaded = await routeRequest(loadPlannerWorkspace(this.scope[2], this.scope[3]));
    if (!isAccountActive(this.scope[1])) return;
    if (!loaded.data) throw new Error(loaded.error ?? "The saved route could not be recovered.");
    const conflict = this.queue.operations.find((op) => op.id === id && op.status === "conflict");
    if (!conflict) return;
    this.queue.archiveBranch(id);
    ownedPlannerRuntime(this.scope, this.client, loaded.data, { confirmedRead: true });
  }
  private prepare(op: OutboxOperation) {
    this.reloadCheckpoint();
    const intent = structuredClone(op.intent) as unknown as RouteTaskIntent;
    if (intent.kind !== "overview" && intent.before) {
      const plan = this.confirmed.plans[intent.input.dayId];
      if (!plan || routePlanSnapshot(plan) !== intent.before)
        throw new SyncFailure(
          "The saved route changed elsewhere. Your configuration is kept.",
          "conflict",
        );
      intent.input.expectedVersion = plan.version;
    }
    return json(intent);
  }
  private async send(intent: RouteTaskIntent) {
    if (intent.kind === "overview") {
      const result = await routeRequest(
        calculateOverviewRoute(intent.input),
        intent.input.legs.length,
      );
      if (!result.data)
        throw new SyncFailure(result.error, result.code === "conflict" ? "conflict" : "failed");
      return json({
        kind: "overview",
        result: {
          operationId: intent.input.operationId,
          stageKey: intent.stageKey,
          generation: intent.generation,
          modes: intent.modes,
          legs: result.data,
        },
      });
    }
    if (intent.kind === "clear") {
      const result = await routeRequest(clearDayRoutePlan(intent.input));
      if (!result.data)
        throw new SyncFailure(result.error, result.code === "conflict" ? "conflict" : "failed");
      return json({ kind: "clear", dayId: intent.input.dayId });
    }
    this.reloadCheckpoint();
    let plan = this.confirmed.saved[intent.input.operationId];
    if (!plan) {
      const result = await routeRequest(saveDayRoutePlan(intent.input));
      if (!result.data)
        throw new SyncFailure(result.error, result.code === "conflict" ? "conflict" : "failed");
      plan = result.data;
      if (routePlanSnapshot(plan) !== JSON.stringify([intent.input.itemIds, intent.input.legModes]))
        throw new SyncFailure(
          "The route changed after saving. Review it before calculating.",
          "conflict",
        );
      const saved = plan;
      await this.checkpoint((checkpoint) => {
        checkpoint.saved[intent.input.operationId] = saved;
      });
    }
    const calculated = await routeRequest(
      calculateDayRoute({
        tripId: this.scope[2],
        variantId: this.scope[3],
        planId: plan.id,
        expectedPlanVersion: plan.version,
        expectedVersion: plan.calculation?.version ?? 0,
        operationId: intent.calculateOperationId,
        expectedInputSnapshot: intent.expectedInputSnapshot,
        telemetryRouteMode: intent.input.telemetryRouteMode,
      }),
      intent.input.legModes.length,
    );
    if (!calculated.data)
      throw new SyncFailure(
        calculated.error,
        calculated.code === "conflict" ? "conflict" : "failed",
      );
    return json({ kind: "day", plan: calculated.data });
  }
  private async ack(op: OutboxOperation) {
    if (!isAccountActive(this.scope[1])) return;
    const ack = op.ack as unknown as {
      kind: string;
      dayId?: string;
      plan?: DayRoutePlan;
      result?: OverviewTaskResult;
    };
    if (!ack) return;
    if (ack.kind !== "overview") {
      const loaded = await routeRequest(
        retryTransientRead(() => loadPlannerWorkspace(this.scope[2], this.scope[3])),
      );
      if (!isAccountActive(this.scope[1])) return;
      if (!loaded.data) throw new Error(loaded.error ?? "The saved route could not be recovered.");
      ownedPlannerRuntime(this.scope, this.client, loaded.data, { confirmedRead: true });
    }
    await this.checkpoint((checkpoint) => {
      if (ack.kind === "overview" && ack.result)
        checkpoint.overview = [
          ack.result,
          ...checkpoint.overview.filter((row) => row.operationId !== ack.result!.operationId),
        ].slice(0, 50);
      if (ack.kind === "day" && ack.plan) checkpoint.plans[ack.plan.day_id] = ack.plan;
      if (ack.kind === "clear" && ack.dayId) checkpoint.plans[ack.dayId] = null;
      delete checkpoint.saved[op.id];
    });
    this.publish();
    queueMicrotask(() => {
      try {
        this.queue.compactAcknowledged();
      } catch {
        /* ACK stays durable. */
      }
    });
  }
  publish() {
    if (!this.queue.isEnabled) return;
    this.client.setQueryData(overviewTaskKey(this.scope), this.confirmed.overview);
    this.client.setQueryData<PlannerWorkspace>(
      plannerQueryKey(this.scope[2], this.scope[3]),
      (workspace) => {
        if (!workspace) return workspace;
        let projected = workspace;
        const pending = this.queue.operations.filter((op) => op.status !== "acknowledged");
        const days = new Set(
          pending.flatMap((op) =>
            "dayId" in (op.intent as unknown as RouteTaskIntent).input
              ? [(op.intent as { input: { dayId: string } }).input.dayId]
              : [],
          ),
        );
        for (const dayId of days) {
          const plan = this.confirmed.plans[dayId];
          projected = {
            ...projected,
            routePlans: [
              ...projected.routePlans.filter((row) => row.day_id !== dayId),
              ...(plan ? [plan] : []),
            ],
          };
        }
        for (const op of pending) {
          const intent = op.intent as unknown as RouteTaskIntent;
          if (intent.kind === "day")
            projected = replacePlan(projected, optimisticPlan(projected, intent.input))!;
          if (intent.kind === "clear")
            projected = {
              ...projected,
              routePlans: projected.routePlans.filter((plan) => plan.day_id !== intent.input.dayId),
            };
        }
        return projected;
      },
    );
  }
}
