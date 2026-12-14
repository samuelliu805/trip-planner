import type { OutboxOperation } from "../editing/outbox";
import type { RegisteredSync } from "../editing/sync-registry";
import { hasChineseTranslation } from "../i18n/translate.ts";
import type { PlannerWorkspace } from "./types";

const plannerActions = new Map([
  ["create", "Add item"],
  ["update", "Edit item"],
  ["delete", "Delete item"],
  ["reorder", "Arrange Activities"],
  ["clear", "Clear items"],
  ["copy", "Copy items"],
  ["insertDay", "Add day"],
  ["removeDay", "Remove day"],
  ["reorderDays", "Reorder days"],
]);

function actionName(prefix: string, kind: string) {
  if (prefix.startsWith("trip-planner:route-outbox:"))
    return kind === "overview" ? "Overview route" : "Day route";
  if (prefix.startsWith("trip-planner:settings-outbox:")) return "Trip settings";
  if (prefix.startsWith("trip-planner:variants-outbox:")) return "Plans";
  if (prefix.startsWith("trip-planner:ideas-outbox:") || /^(idea|booking|comparison)\./.test(kind))
    return "Ideas";
  if (/^(share|image)\./.test(kind)) return "Share settings";
  if (kind.startsWith("attachment.")) return "Attachments";
  return plannerActions.get(kind) ?? "Trip";
}

export function syncIssue(
  entry: RegisteredSync,
  operation: OutboxOperation,
  workspace?: PlannerWorkspace,
) {
  const { kind, input } = operation.intent as {
    kind: string;
    input?: { dayId?: string; targetDayId?: string; title?: string; id?: string };
  };
  const action = actionName(entry.queue.prefix, kind);
  const day = workspace?.days.find((day) => day.id === (input?.dayId ?? input?.targetDayId));
  const item = day?.items.find((item) => item.id === input?.id);
  const title = typeof input?.title === "string" ? input.title : item?.title;
  const network = isNetworkError(operation.error);
  const conflict = operation.status === "conflict" && !network;
  const removed =
    operation.error === "The edited item was removed. Your local edit is kept." ||
    operation.error === "The target day was removed. Your local edit is kept.";
  const reapply = conflict && Boolean(entry.reapply) && kind === "update" && !removed;
  const message = network
    ? "Could not reach the server. Your change is saved on this device. Check your connection and retry."
    : conflict
      ? removed
        ? "This item or day was removed. Download your edit before discarding it."
        : reapply
          ? "The saved item changed. Reapply your edit to overwrite it, or discard your edit to keep the saved version."
          : action === "Overview route" || action === "Day route"
            ? "The route or its stops changed. Review the latest route before calculating again."
            : "The saved version changed. Download your local change before discarding it, then review the latest version."
      : friendlySyncError(operation.error);
  return {
    action,
    title,
    day: day?.day_number,
    plan: workspace?.variant.name,
    conflict,
    reapply,
    message,
  };
}

function isNetworkError(message = "") {
  return /^(?:TypeError: )?(?:failed to fetch|fetch failed|load failed|networkerror when attempting to fetch resource|network request failed|the internet connection appears to be offline)\.?$/i.test(
    message.trim(),
  );
}

export function friendlySyncError(message = "") {
  if (isNetworkError(message))
    return "Could not reach the server. Check your connection and try again.";
  if (/^HTTP 40[13]$/.test(message))
    return "Check that you are signed in and can edit this trip, then retry.";
  if (hasChineseTranslation(message)) return message;
  return "Could not confirm this change. Retry or download a copy before discarding it.";
}
