"use client";

import { Localized, T, useI18n } from "@/features/i18n/i18n-provider";
import { Lightbulb, LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { useResearchSync } from "../use-research-sync";
import { useDurableFields } from "@/features/editing/use-durable-fields";
import { useDraftScope } from "@/features/editing/draft-scope";
import { editingStorageKey } from "@/features/editing/draft-storage";
import { LocalDraftStatus } from "@/features/editing/local-draft-status";

import { Button } from "@/components/ui/button";
import { AutoDismissAlert } from "@/components/ui/auto-dismiss-alert";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PriceInput } from "@/components/ui/price-input";
import { NativeSelect } from "@/components/ui/native-select";
import { priceFromExpression, parsedPriceExpression } from "@/lib/price-expression";
import type { ItineraryItem, PlannerDay } from "@/features/itinerary/types";
import {
  tripCurrencyCodes,
  tripCurrencyCodesForLocale,
  tripCurrencyLabel,
} from "@/features/trips/currencies";
import { newTelemetryOperationId } from "@/lib/telemetry/product";
import { captureBrowserProductEvent } from "@/lib/telemetry/product-client";

import { nativeSelectClass, ResearchField } from "./form-controls";
import { capturePlanItemAsResearch } from "../capture-plan-item";
import {
  compareHrefForPlanContext,
  matchingPlanResearchItems,
  type PlanResearchContext,
} from "../urls";
import type { PlanResearchItem } from "../types";

const currencies: readonly string[] = tripCurrencyCodes;

export function PlannerResearchActions({
  compact = false,
  context,
  currency,
  days,
  items,
  sourceItem,
  tripId,
}: {
  compact?: boolean;
  context: PlanResearchContext & { label: string };
  currency: string;
  days: PlannerDay[];
  items: PlanResearchItem[];
  sourceItem?: ItineraryItem;
  tripId: string;
}) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const runtime = useResearchSync(tripId);
  const local = useDurableFields(
    editingStorageKey(
      useDraftScope(tripId, "ideas"),
      `from-plan:${context.itemId ?? context.dayId}:${context.category}`,
    ),
    { text: context.itemId ? context.label : "", price: "", selectedCurrency: currency },
  );
  const { text, price, selectedCurrency } = local.values;
  const setText = (value: string) => local.set("text", value);
  const setPrice = (value: string) => local.set("price", value);
  const setSelectedCurrency = (value: string) => local.set("selectedCurrency", value);
  const pending = false;
  const [error, setError] = useState<string>();
  const [feedback, setFeedback] = useState<string>();
  const count = matchingPlanResearchItems(items, context).length;

  function savePlanSnapshot() {
    if (!sourceItem || pending) return;
    setError(undefined);
    const operationId = newTelemetryOperationId();
    captureBrowserProductEvent(
      "research_create_started",
      { ideas_category: context.category, operation_id: operationId, surface: "research_editor" },
      { actorType: "authenticated" },
    );
    try {
      if (!runtime) throw new Error("The Idea could not be stored locally.");
      runtime.accept({
        kind: "create",
        input: {
          ...capturePlanItemAsResearch({
            category: context.category,
            days,
            item: sourceItem,
            tripId,
          }),
          flightVariantId: context.category === "flight" ? context.variantId : undefined,
          draftSessionId: operationId,
          operationId,
        },
      });
      setFeedback("Saved locally");
    } catch (error) {
      setError(String(error));
    }
  }

  function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = text.trim();
    const isUrl = /^https?:\/\/\S+$/i.test(value);
    const hasPrice = price.trim() !== "";
    setError(undefined);
    const operationId = newTelemetryOperationId();
    captureBrowserProductEvent(
      "research_create_started",
      { ideas_category: context.category, operation_id: operationId, surface: "research_editor" },
      { actorType: "authenticated" },
    );
    try {
      if (!runtime || local.getError())
        throw new Error(local.getError() ?? "The Idea could not be stored locally.");
      if (hasPrice && parsedPriceExpression(price) === undefined)
        throw new Error("The price expression is incomplete.");
      runtime.accept({
        kind: "create",
        input: {
          category: context.category,
          currency: hasPrice ? selectedCurrency : null,
          dayId: context.dayId,
          itemId: context.itemId,
          sourceUrl: isUrl ? value : null,
          title: isUrl ? null : value,
          totalPriceAmount: hasPrice ? priceFromExpression(price) : null,
          tripId,
          flightVariantId: context.category === "flight" ? context.variantId : undefined,
          draftSessionId: operationId,
          operationId,
        },
      });
      local.discard();
      setOpen(false);
      setFeedback("Saved locally");
    } catch (error) {
      setError(String(error));
    }
  }

  return (
    <>
      <div className={`flex min-w-0 items-center gap-1 ${compact ? "w-full" : ""}`}>
        <Button
          className={compact ? "h-11 min-w-0 flex-1 px-3 text-xs" : "h-7 px-2.5 text-xs"}
          aria-busy={pending}
          disabled={pending}
          onClick={() => (sourceItem ? void savePlanSnapshot() : setOpen(true))}
          size="sm"
          type="button"
          variant="ghost"
        >
          {pending ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
          ) : (
            <Lightbulb aria-hidden="true" className="size-3.5" />
          )}{" "}
          <Localized value={pending ? "Saving…" : "Save idea"} />
        </Button>
        <Button
          asChild
          className={compact ? "h-11 min-w-0 flex-1 px-3 text-xs" : "h-7 px-2.5 text-xs"}
          size="sm"
          variant="ghost"
        >
          <Link href={compareHrefForPlanContext(tripId, context)}>
            {count ? t("See {count} alternative(s)", { count }) : t("Compare prices")}
          </Link>
        </Button>
      </div>
      <AutoDismissAlert
        className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-[80] max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-xl text-xs font-medium"
        onDismiss={() => setFeedback(undefined)}
        tone="success"
        value={feedback}
      >
        {feedback ? <Localized value={feedback} /> : null}
      </AutoDismissAlert>
      <AutoDismissAlert
        className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-[80] max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-xl text-xs font-medium"
        delayMilliseconds={8_000}
        onDismiss={() => setError(undefined)}
        role="alert"
        tone="destructive"
        value={error && !open ? error : undefined}
      >
        {error ? <Localized value={error} /> : null}
      </AutoDismissAlert>
      <Dialog onOpenChange={setOpen} open={open}>
        <DialogContent>
          <form onSubmit={save}>
            <DialogHeader>
              <DialogTitle>
                <T message={"Save idea"} />
              </DialogTitle>
              <DialogDescription>
                {context.label} <T message={" · Add details later. Your Plan will not change. "} />
              </DialogDescription>
            </DialogHeader>
            <div className="research-form-grid space-y-4 px-5 py-5 sm:px-6">
              <LocalDraftStatus
                draft={local}
                onDiscard={() => {
                  if (local.discard()) setOpen(false);
                }}
              />
              <ResearchField label="Name, link, or note">
                <Input
                  autoFocus
                  maxLength={5000}
                  onChange={(event) => setText(event.target.value)}
                  placeholder="Hilton member rate…"
                  data-i18n-placeholder={"Hilton member rate…"}
                  value={text}
                />
              </ResearchField>
              <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_6.5rem] gap-3">
                <ResearchField label="Total price (optional)">
                  <PriceInput onValueChange={setPrice} placeholder="642" value={price} />
                </ResearchField>
                <ResearchField label="Currency">
                  <NativeSelect
                    className={nativeSelectClass}
                    onChange={(event) => setSelectedCurrency(event.target.value)}
                    value={selectedCurrency}
                  >
                    {(currencies.includes(currency)
                      ? tripCurrencyCodesForLocale(locale)
                      : [currency, ...tripCurrencyCodesForLocale(locale)]
                    ).map((value) => (
                      <option key={value} value={value}>
                        {tripCurrencyLabel(value, locale)}
                      </option>
                    ))}
                  </NativeSelect>
                </ResearchField>
              </div>
              {error ? (
                <p className="text-sm text-destructive" role="alert">
                  <Localized value={error} />
                </p>
              ) : null}
            </div>
            <DialogFooter>
              <Button
                disabled={pending}
                onClick={() => setOpen(false)}
                type="button"
                variant="ghost"
              >
                <T message={" Cancel "} />
              </Button>
              <Button aria-busy={pending} disabled={!text.trim() || pending} type="submit">
                {pending ? (
                  <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
                ) : null}{" "}
                <Localized value={pending ? "Saving…" : "Save"} />
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
