"use client";

import { useEffect, useEffectEvent, useState, useSyncExternalStore, type ReactNode } from "react";
import { useI18n } from "../../i18n/i18n-provider";
import { HistoryActions, type Actions } from "./planner-history-menu";
import { usePlannerOutbox } from "../planner-outbox-provider";
import { usePlannerPersistence } from "../planner-persistence";
import { HistoryConflict, PlannerHistory, type Direction } from "../planner-history";
import { historyIntents } from "../history-intents";

const storageKey = "trip-planner:planner-history:v1";
const conflict = "This Plan changed elsewhere. Undo and redo history was cleared.";

export function PlannerHistoryProvider({
  children,
  disabled,
  onMove,
}: {
  children: ReactNode;
  disabled: boolean;
  onMove: () => void;
}) {
  const { t } = useI18n();
  const outbox = usePlannerOutbox();
  const guest = usePlannerPersistence();
  const [local] = useState(() => new PlannerHistory());
  const history = guest?.history ?? local;
  const available = useSyncExternalStore(history.subscribe, history.available, () => 0);
  const warn = useEffectEvent(() => window.alert(t(conflict)));
  useEffect(() => {
    if (!outbox && !guest) return;
    outbox?.attachHistory(history);
    const current = () => (guest ? guest.currentWorkspace() : outbox!.project());
    const scope = JSON.stringify(
      outbox?.scope ?? ["guest", current().variant.trip_id, current().variant.id],
    );
    // Pagehide also fires on reload. Consume the handoff only in a reloaded
    // document, never on a fresh navigation, back/forward or tab duplication.
    const hide = (event: PageTransitionEvent) => {
      try {
        sessionStorage.removeItem(storageKey);
        if (!event.persisted && history.available())
          sessionStorage.setItem(storageKey, JSON.stringify({ scope, raw: history.serialize() }));
      } catch {
        /* Storage disabled or full: edits still go through the normal persistence path. */
      }
    };
    const show = (event: PageTransitionEvent) => {
      if (event.persisted) history.clear();
    };
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const saved = sessionStorage.getItem(storageKey);
        sessionStorage.removeItem(storageKey);
        const navigation = performance.getEntriesByType("navigation")[0] as
          PerformanceNavigationTiming | undefined;
        if (saved && navigation?.type === "reload") {
          const entry = JSON.parse(saved);
          if (entry.scope === scope) history.resume(entry.raw, current());
        }
      } catch (error) {
        if (error instanceof HistoryConflict) warn();
      }
      checkSync();
    });
    const checkSync = () => {
      const blocked = outbox?.queue.operations.find(
        (op) => history.owns(op.id) && (op.status === "conflict" || op.status === "failed"),
      );
      if (!blocked) return;
      history.clear();
      if (blocked.status === "conflict") warn();
    };
    const unsubscribe = outbox?.queue.subscribe(checkSync);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      active = false;
      unsubscribe?.();
      outbox?.attachHistory();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      history.clear();
    };
  }, [history, outbox, guest]);

  function move(direction: Direction) {
    if (!outbox && !guest) return;
    try {
      const current = guest ? guest.currentWorkspace() : outbox!.project();
      history.move(direction, current, (target) => {
        if (guest) return guest.restoreWorkspace(target);
        const { intents, rebound } = historyIntents(current, target);
        for (const intent of intents) outbox!.accept(intent);
        if (rebound) history.rebindDay(...rebound);
      });
      onMove();
    } catch (error) {
      window.alert(
        error instanceof HistoryConflict
          ? t(conflict)
          : t("Could not restore this change. Please check the Plan."),
      );
    }
  }
  const actions: Actions = disabled
    ? {}
    : {
        undo: available & 1 ? () => move("undo") : undefined,
        redo: available & 2 ? () => move("redo") : undefined,
      };
  const shortcut = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      !(event.metaKey || event.ctrlKey) ||
      event.key.toLowerCase() !== "z"
    )
      return;
    if (
      event.target instanceof Element &&
      event.target.closest(
        "input, textarea, select, [contenteditable], [role='textbox'], [role='dialog'], [role='alertdialog'], [data-planner-editor-dock]",
      )
    )
      return;
    const run = event.shiftKey ? actions.redo : actions.undo;
    if (run) {
      event.preventDefault();
      run();
    }
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcut(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
  return <HistoryActions.Provider value={actions}>{children}</HistoryActions.Provider>;
}
