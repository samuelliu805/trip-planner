"use client";

import { useState, useSyncExternalStore } from "react";
import { Popover } from "radix-ui";
import { AlertCircle, Check, LoaderCircle } from "lucide-react";
import { T, useI18n } from "@/features/i18n/i18n-provider";
import { Button } from "@/components/ui/button";
import { useQueryClient } from "@tanstack/react-query";
import { archiveSyncBranch } from "../../editing/archive-sync-branch";
import { plannerQueryKey } from "../planner-query";
import type { PlannerWorkspace } from "../types";
import { friendlySyncError, syncIssue } from "../sync-issue";
import { usePlannerOutbox } from "../planner-outbox-provider";
import { useDraftScope } from "../../editing/draft-scope";
import {
  subscribeSync,
  syncRevision,
  tripSyncQueues,
  tripLocalActivities,
} from "../../editing/sync-registry";

export function PlannerSyncStatus({ mutating, tripId }: { mutating: boolean; tripId?: string }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [resolving, setResolving] = useState<string>();
  const [error, setError] = useState<string>();
  const runtime = usePlannerOutbox();
  const scope = useDraftScope(tripId ?? runtime?.scope[2] ?? "", "");
  useSyncExternalStore(subscribeSync, syncRevision, () => 0);
  const entries = tripSyncQueues(scope);
  const activities = tripLocalActivities(scope);
  const failures = entries.flatMap((entry) =>
    entry.queue.operations
      .filter(({ status }) => status === "failed" || status === "conflict")
      .map((operation) => {
        const workspace = client.getQueryData<PlannerWorkspace>(
          plannerQueryKey(entry.scope[2], entry.scope[3]),
        );
        return { entry, operation, issue: syncIssue(entry, operation, workspace) };
      }),
  );
  const syncing = entries.some((entry) =>
    entry.queue.operations.some(({ status }) => status === "sending"),
  );
  const waiting =
    entries.some((entry) => entry.queue.operations.some(({ status }) => status === "queued")) ||
    activities.some((entry) => entry.state === "pending");
  const localError =
    entries.some((entry) => entry.queue.storageError) ||
    activities.some((entry) => entry.state === "local-failure");
  const failedActivities = activities.filter((entry) => entry.state === "failed");
  const label = localError
    ? "Local save failed"
    : failures.some(({ issue }) => issue.conflict)
      ? "Conflict"
      : failures.length || failedActivities.length
        ? "Sync failed"
        : waiting && typeof navigator !== "undefined" && !navigator.onLine
          ? "Offline"
          : syncing || mutating || activities.some((entry) => entry.state === "working")
            ? "Syncing"
            : waiting
              ? "Pending sync"
              : "Synced";
  const displayLabel = label === "Conflict" ? "Review edits" : label;
  const inFlight = label === "Syncing" || label === "Pending sync";
  return (
    <Popover.Root>
      <div className="relative min-w-0 max-w-36 text-xs" data-sync-status={label}>
        <Popover.Trigger asChild>
          <button
            type="button"
            data-sync-trigger
            className="flex min-h-11 cursor-pointer items-center gap-1.5 px-1.5"
            aria-label={t(displayLabel)}
          >
            {inFlight ? (
              <LoaderCircle
                aria-hidden="true"
                data-sync-indicator="busy"
                className="size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none"
              />
            ) : label === "Synced" ? (
              <Check aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            ) : label !== "Offline" ? (
              <AlertCircle aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
            ) : null}
            <span role="status" aria-live="polite">
              <T message={displayLabel} />
            </span>
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            align="end"
            sideOffset={4}
            collisionPadding={8}
            className="z-[120] max-h-[min(18rem,var(--radix-popover-content-available-height))] w-[min(21rem,calc(100vw-1rem))] overflow-auto rounded-lg border bg-background p-4 text-sm leading-relaxed shadow-md [overflow-wrap:anywhere]"
          >
            {error ? <p role="alert">{t(friendlySyncError(error))}</p> : null}
            {localError ? (
              <p role="alert">
                <T message="This browser could not save changes. Keep this page open and check available storage." />
              </p>
            ) : null}
            {failedActivities.length ? (
              <p role="alert">
                <T message="A place lookup or upload failed. Check your connection and retry in the editor." />
              </p>
            ) : null}
            {failures.map(({ entry, operation, issue }) => (
              <div className="space-y-2 border-b py-2 last:border-0" key={operation.id}>
                <p className="font-semibold">
                  {[
                    issue.plan,
                    issue.day && t("Day {day}", { day: issue.day }),
                    t(issue.action),
                    issue.title,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
                <p role="alert">{t(issue.message)}</p>
                <div className="flex flex-wrap gap-1">
                  {!issue.conflict ? (
                    <Button
                      className="min-h-11"
                      size="sm"
                      onClick={() => {
                        setError(undefined);
                        entry.queue.retry(operation.id);
                      }}
                    >
                      <T message="Retry" />
                    </Button>
                  ) : null}
                  {issue.reapply ? (
                    <Button
                      className="min-h-11"
                      size="sm"
                      disabled={resolving === operation.id}
                      onClick={async () => {
                        if (!window.confirm(t("Apply your local edit over the latest saved item?")))
                          return;
                        setResolving(operation.id);
                        setError(undefined);
                        try {
                          await entry.reapply?.(operation.id);
                        } catch (failure) {
                          setError(failure instanceof Error ? failure.message : String(failure));
                        } finally {
                          setResolving(undefined);
                        }
                      }}
                    >
                      <T message="Reapply my changes" />
                    </Button>
                  ) : null}
                  <Button
                    className="min-h-11"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const url = URL.createObjectURL(
                        new Blob([JSON.stringify(operation, null, 2)], {
                          type: "application/json",
                        }),
                      );
                      const link = document.createElement("a");
                      link.href = url;
                      link.download = "therewego-sync-changes.json";
                      link.click();
                      window.setTimeout(() => URL.revokeObjectURL(url), 0);
                    }}
                  >
                    <T message="Download changes" />
                  </Button>
                  <Button
                    className="min-h-11"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      if (
                        !window.confirm(
                          t(
                            "Discard this local change and its dependent changes? Server changes already committed will remain.",
                          ),
                        )
                      )
                        return;
                      try {
                        archiveSyncBranch(entries, entry, operation.id);
                        void client.invalidateQueries({ queryKey: ["planner", scope[2]] });
                        void client.invalidateQueries({ queryKey: ["planner-variants", scope[2]] });
                        void client.invalidateQueries({
                          queryKey: ["research-workspace", scope[2]],
                        });
                      } catch (failure) {
                        setError(String(failure));
                      }
                    }}
                  >
                    <T message="Discard changes" />
                  </Button>
                </div>
              </div>
            ))}
            {!failures.length && !localError && !failedActivities.length ? (
              <T message={displayLabel} />
            ) : null}
          </Popover.Content>
        </Popover.Portal>
      </div>
    </Popover.Root>
  );
}
