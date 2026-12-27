import { SyncFailure, type DurableOutbox, type OutboxOperation } from "../editing/outbox";
import { tripSyncQueues } from "../editing/sync-registry";
import type { PlannerWorkspace } from "../itinerary/types";
import type { RouteTaskIntent } from "./route-task-intent";
import type { DayRoutePlan } from "./types";

const waiting = "Waiting for itinerary changes to sync. Check your connection and sync status.";
const offline = "Your route is queued and will continue when you are online.";
const failed = (op: OutboxOperation) => op.status === "failed" || op.status === "conflict";

function operationsFor(queue: DurableOutbox | undefined, resource: string) {
  return (
    queue?.operations.filter(
      (op) => op.status !== "acknowledged" && op.resources.includes(resource),
    ) ?? []
  );
}

// Queued work can be offline or waiting for a failed parent indefinitely.
// Only show the calculation spinner while a request is actually underway.
export function routeTaskState(
  queue: DurableOutbox | undefined,
  resource: string,
  overview?: { stageKey: string; generation: number },
) {
  const operations = operationsFor(queue, resource).filter((op) => {
    if (!overview) return true;
    const intent = op.intent as unknown as RouteTaskIntent;
    return (
      intent.kind === "overview" &&
      intent.stageKey === overview.stageKey &&
      intent.generation === overview.generation
    );
  });
  const failure = operations.find(failed);
  const queued = operations.find((op) => op.status === "queued");
  return {
    pending: operations.some((op) => op.status === "sending"),
    failure,
    error:
      queue?.storageError ??
      failure?.error ??
      (queued && !navigator.onLine ? offline : queued?.dependsOn.length ? waiting : undefined),
  };
}

function matchesRequest(a: RouteTaskIntent, b: RouteTaskIntent) {
  if (a.kind === "day" && b.kind === "day")
    return a.expectedInputSnapshot === b.expectedInputSnapshot;
  if (a.kind === "overview" && b.kind === "overview")
    return (
      a.stageKey === b.stageKey &&
      a.generation === b.generation &&
      a.input.expectedInputSnapshot === b.input.expectedInputSnapshot &&
      JSON.stringify(a.input.legs) === JSON.stringify(b.input.legs)
    );
  return a.kind === "clear" && b.kind === "clear";
}

function plannerParents(
  scope: string[],
  workspace: PlannerWorkspace | undefined,
  intent: RouteTaskIntent,
) {
  const days = new Set<string>();
  if (intent.kind !== "overview") days.add(intent.input.dayId);
  if (intent.kind === "day")
    for (const day of workspace?.days ?? [])
      if (day.items.some((item) => intent.input.itemIds.includes(item.id))) days.add(day.id);
  return tripSyncQueues(scope)
    .filter(
      ({ queue, scope: owner }) =>
        queue.prefix.startsWith("trip-planner:outbox:") && owner[3] === scope[3],
    )
    .flatMap(({ queue }) =>
      queue.operations.filter(
        (op) =>
          op.status !== "acknowledged" &&
          (intent.kind === "overview" ||
            op.resources.some((resource) => resource === "*" || days.has(resource))),
      ),
    );
}

export function enqueueRouteTask(
  queue: DurableOutbox,
  scope: string[],
  workspace: PlannerWorkspace | undefined,
  intent: RouteTaskIntent,
  saved: Record<string, DayRoutePlan>,
) {
  const resource = intent.kind === "overview" ? "overview" : intent.input.dayId;
  const prior = operationsFor(queue, resource);
  const failure = prior.find(failed);
  const parents = plannerParents(scope, workspace, intent);
  if (queue.storageError) throw new Error(queue.storageError);
  if (!failure && prior.length) {
    if (matchesRequest(prior[0].intent as unknown as RouteTaskIntent, intent)) {
      void queue.pump();
      return;
    }
    const original = prior[0].intent as unknown as RouteTaskIntent;
    // A second explicit click after editing a stop replaces an unsent calculation.
    // A sent request, including one with an uncertain outcome, must keep its wire ID.
    if (
      prior.length !== 1 ||
      original.kind !== "day" ||
      intent.kind !== "day" ||
      prior[0].status !== "queued" ||
      prior[0].attempts !== 0 ||
      prior[0].wire ||
      prior[0].ack
    )
      throw new SyncFailure("Wait for the current route request to finish.");
    if (parents.some(failed)) throw new SyncFailure(waiting);
    intent.input.expectedVersion = original.input.expectedVersion;
    queue.archiveBranch(prior[0].id);
  }
  if (parents.some(failed)) throw new SyncFailure(waiting);
  if (failure) {
    const original = (failure.wire ?? failure.intent) as unknown as RouteTaskIntent;
    // A saved plan can lose a calculation race to a place edit. A new
    // explicit request can use that known plan version, with the usual CAS
    // check and the new place dependencies. A plan conflict still needs reload.
    const changedDay =
      original.kind === "day" && intent.kind === "day" && !matchesRequest(original, intent);
    if (parents.length && !changedDay) throw new SyncFailure(waiting);
    if (
      failure.status === "conflict" &&
      intent.kind !== "overview" &&
      !(changedDay && saved[failure.id])
    )
      throw new SyncFailure("Reload the latest route before calculating again.", "conflict");
    if (failure.status === "failed" && matchesRequest(original, intent)) {
      // Older clients could stack identical clicks behind the failed request.
      // Keep its operation IDs, saved plan and ACK, never replay its stale children.
      for (const child of queue.dependentBranch(failure.id).slice(1))
        if (queue.operations.includes(child)) queue.archiveBranch(child.id);
      queue.retry(failure.id);
      return;
    }
    // A changed configuration explicitly supersedes this failed route only.
    // The optimistic version can be one or more saves ahead of the database.
    if (intent.kind !== "overview" && original.kind !== "overview")
      intent.input.expectedVersion = saved[failure.id]?.version ?? original.input.expectedVersion;
    queue.archiveBranch(failure.id);
  }
  queue.enqueue(
    intent.input.operationId,
    [resource],
    JSON.parse(JSON.stringify(intent)),
    parents.map((op) => op.id),
  );
}

// Allow a full 12s provider timeout per batch of three legs, plus time for
// authorization and persistence. Bound each step separately so a late save
// can never advance to a paid calculation after the user saw a timeout.
export async function routeRequest<T>(request: Promise<T>, legs = 0): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new SyncFailure("The route request timed out. Please retry.")),
          30000 + Math.ceil(legs / 3) * 12000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
