"use client";

import { T, useI18n } from "@/features/i18n/i18n-provider";
import { Plus } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { PlannerVariant } from "@/features/itinerary/types";

import type { PublicItineraryLink } from "../types";

export function PublicSharePagePicker({
  hasDraft,
  links,
  onCreate,
  onSelect,
  selectedPageId,
  variants,
}: {
  hasDraft: boolean;
  links: PublicItineraryLink[];
  onCreate: () => void;
  onSelect: (pageId: string) => void;
  selectedPageId: string;
  variants: PlannerVariant[];
}) {
  const { t } = useI18n();

  return (
    <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
      <div className="min-w-0">
        <Select onValueChange={onSelect} value={selectedPageId}>
          <SelectTrigger
            aria-label={t("Shareable page")}
            className="min-h-11 min-w-0 [&>span]:truncate [&>svg]:shrink-0"
            id="share-page-picker"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {links.map((page, index) => (
              <SelectItem key={page.id} value={page.id}>
                {page.shareTitle || t("Shareable page {number}", { number: index + 1 })} ·{" "}
                {variants.find(({ id }) => id === page.variantId)?.name ?? t("Saved route")}
              </SelectItem>
            ))}
            {(selectedPageId === "new" || hasDraft) && (
              <SelectItem value="new">
                <T message="Draft" />
              </SelectItem>
            )}
          </SelectContent>
        </Select>
      </div>
      {selectedPageId !== "new" && (
        <Button className="min-h-11" onClick={onCreate} type="button" variant="outline">
          <Plus className="size-4" /> <T message={" New shareable page "} />
        </Button>
      )}
    </div>
  );
}
