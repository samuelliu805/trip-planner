"use client";

import { createContext, useContext } from "react";
import type { Direction } from "../history-change";
import { Undo2, Redo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContextMenuItem } from "@/components/ui/context-menu";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useI18n } from "../../i18n/i18n-provider";

export type Actions = Partial<Record<Direction, () => void>>;
export const HistoryActions = createContext<Actions>({});

export function HistoryMenuItems({
  context,
  runAction,
}: {
  context?: boolean;
  runAction?: (action: () => void) => void;
}) {
  const { t } = useI18n();
  const actions = useContext(HistoryActions);
  const Item = context ? ContextMenuItem : DropdownMenuItem;
  return (["undo", "redo"] as const).map((direction) => {
    const run = actions[direction];
    const Icon = direction === "undo" ? Undo2 : Redo2;
    const label = (
      <>
        <Icon aria-hidden className="size-4" />
        {t(direction === "undo" ? "Undo" : "Redo")}
      </>
    );
    return runAction ? (
      <Button
        key={direction}
        variant="ghost"
        className="min-h-11 w-full justify-start px-3 font-normal"
        disabled={!run}
        onClick={() => run && runAction(run)}
      >
        {label}
      </Button>
    ) : (
      <Item
        key={direction}
        disabled={!run}
        onSelect={run}
        aria-keyshortcuts={
          direction === "undo" ? "Control+Z Meta+Z" : "Control+Shift+Z Meta+Shift+Z"
        }
      >
        {label}
      </Item>
    );
  });
}
