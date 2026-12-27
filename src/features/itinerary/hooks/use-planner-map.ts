"use client";

import { useMemo, useState } from "react";

import { categories } from "@/features/itinerary/components/planner-config";
import { useI18n } from "@/features/i18n/i18n-provider";
import type {
  PlannerComparisonScope,
  PlannerMapMode,
} from "@/features/itinerary/components/planner-map-types";
import type { GridCoordinate } from "@/features/itinerary/grid-interactions";
import type { PlannerVariant, PlannerWorkspace } from "@/features/itinerary/types";
import type { PlannerMapLine, PlannerMapMarker } from "@/features/maps/planner-map-model";
import { buildOverviewRouteLines, deriveOverviewStages } from "@/features/routes/overview";
import {
  buildDayRouteLines,
  buildDayRouteMarkers,
  buildFlightEndpointMarkers,
  type DayRouteLineStop,
} from "@/features/routes/day-route-map";
import type { DayRouteUi } from "@/features/routes/use-day-route";
import { useOverviewRoute } from "@/features/routes/use-overview-route";
import { deriveOverviewDefaultModes } from "@/features/routes/overview-transport";
import type { DayMapLayer } from "@/features/routes/day-city-map";
import { useVariantComparison } from "@/features/variants/use-variant-comparison";
import { useVariantDecisionSummary } from "@/features/variants/use-variant-decision-summary";
import { newTelemetryOperationId } from "@/lib/telemetry/product";
import { captureBrowserProductEvent } from "@/lib/telemetry/product-client";
import { usePlannerPersistence } from "@/features/itinerary/planner-persistence";
import { flightEndpointParentId } from "@/features/itinerary/flight-endpoints";

export function usePlannerMap(
  workspace: PlannerWorkspace,
  selectionEnd: GridCoordinate,
  setSelectionAnchor: (coordinate: GridCoordinate) => void,
  setSelectionEnd: (coordinate: GridCoordinate) => void,
  dayRoute: DayRouteUi,
  variants: PlannerVariant[],
) {
  const persistence = usePlannerPersistence();
  const { locale, t } = useI18n();
  const [mapMode, setMapMode] = useState<PlannerMapMode>("overview");
  const [comparisonDayNumber, setComparisonDayNumber] = useState<number>();
  const [comparisonReturnMode, setComparisonReturnMode] =
    useState<Exclude<PlannerMapMode, "comparison">>("overview");
  const [selectedItemId, setSelectedItemId] = useState<string>();
  const [comparisonSheetOpen, setComparisonSheetOpen] = useState(false);
  const [decisionSummaryPanelOpen, setDecisionSummaryPanelOpen] = useState(false);
  const [decisionSummarySheetOpen, setDecisionSummarySheetOpen] = useState(false);
  const [dayLayerState, setDayLayerState] = useState<{
    dayId: string;
    layer: DayMapLayer;
  } | null>(null);
  const variantId = workspace.variant.id;
  const comparison = useVariantComparison({
    activeVariantId: variantId,
    dayNumber: comparisonDayNumber,
    dayRouteEditing: dayRoute.editing,
    enabled: mapMode === "comparison",
    tripId: workspace.variant.trip_id,
    variants,
  });
  const decisionSummary = useVariantDecisionSummary({
    enabled: mapMode === "comparison" && (decisionSummaryPanelOpen || decisionSummarySheetOpen),
    tripId: workspace.variant.trip_id,
    variants,
  });
  const selectedMapItem = useMemo(
    () =>
      selectedItemId
        ? workspace.days.flatMap(({ items }) => items).find(({ id }) => id === selectedItemId)
        : undefined,
    [selectedItemId, workspace.days],
  );
  const overviewStages = useMemo(
    () => deriveOverviewStages(workspace.days, locale),
    [locale, workspace.days],
  );
  const overviewDefaultModes = useMemo(
    () => deriveOverviewDefaultModes(workspace.days, overviewStages),
    [overviewStages, workspace.days],
  );
  const overviewRoute = useOverviewRoute(
    overviewStages,
    overviewDefaultModes,
    workspace.variant.trip_id,
    variantId,
  );
  const overviewMarkers = useMemo<PlannerMapMarker[]>(
    () => [
      ...overviewStages.map((stage) => ({
        address: stage.address,
        appearance: "overview" as const,
        entries: stage.entries.map((entry) => ({ ...entry, kind: "city" as const })),
        id: stage.id,
        itemIds: stage.entries.map(({ itemId }) => itemId),
        label: stage.firstDayLabel,
        latitude: stage.latitude,
        longitude: stage.longitude,
        summary: t("{range} · City/town stage {position}", {
          position: stage.position,
          range: stage.dayRangeLabel,
        }),
      })),
      ...buildFlightEndpointMarkers(workspace.days, locale),
    ],
    [locale, overviewStages, t, workspace.days],
  );
  const overviewLines = useMemo<PlannerMapLine[]>(
    () => buildOverviewRouteLines(overviewStages, overviewRoute.calculatedLegs),
    [overviewRoute.calculatedLegs, overviewStages],
  );
  const routeStopIds = useMemo(
    () => dayRoute.displayDraft?.itemIds ?? [],
    [dayRoute.displayDraft?.itemIds],
  );
  const calculatedStopItemIds = useMemo(
    () =>
      dayRoute.plan?.stops
        .slice()
        .sort((a, b) => a.position - b.position)
        .map(({ item_id }) => item_id) ?? [],
    [dayRoute.plan?.stops],
  );
  const routeLineStops = useMemo(() => {
    const itemsById = new Map(dayRoute.stopItems.map((item) => [item.id, item]));
    return routeStopIds.flatMap((itemId): DayRouteLineStop[] => {
      const item = itemsById.get(itemId);
      return item?.place
        ? [
            {
              itemId,
              latitude: item.place.latitude,
              longitude: item.place.longitude,
            },
          ]
        : [];
    });
  }, [dayRoute.stopItems, routeStopIds]);
  const dayRouteMarkers = useMemo(
    () => buildDayRouteMarkers(dayRoute.activeDay, routeStopIds, dayRoute.previousDay, locale),
    [dayRoute.activeDay, dayRoute.previousDay, locale, routeStopIds],
  );
  const dayRouteLines = useMemo(
    () =>
      buildDayRouteLines(
        dayRoute.plan?.calculation ?? null,
        calculatedStopItemIds,
        routeLineStops,
        dayRoute.displayDraft?.legModes,
        dayRoute.plan && {
          dayId: dayRoute.plan.day_id,
          tripId: dayRoute.plan.trip_id,
          variantId: dayRoute.plan.variant_id,
        },
      ),
    [calculatedStopItemIds, dayRoute.displayDraft?.legModes, dayRoute.plan, routeLineStops],
  );
  const dayMapLayer =
    dayLayerState && dayLayerState.dayId === dayRoute.activeDay?.id ? dayLayerState.layer : "all";
  const dayMarkers = dayRouteMarkers;
  const dayLines = dayRouteLines;
  const comparisonMarkers = comparison.visiblePresentations.flatMap(({ markers }) => markers);
  const comparisonLines = comparison.visiblePresentations.flatMap(({ lines }) => lines);
  const compactMapMarkers =
    mapMode === "comparison"
      ? comparisonMarkers
      : mapMode === "overview"
        ? overviewMarkers
        : dayMarkers;
  const compactMapLines =
    mapMode === "comparison" ? comparisonLines : mapMode === "overview" ? overviewLines : dayLines;
  const mapMarkers =
    mapMode === "comparison"
      ? comparisonMarkers
      : mapMode === "overview"
        ? overviewMarkers
        : dayMarkers;
  const mapLines =
    mapMode === "comparison" ? comparisonLines : mapMode === "overview" ? overviewLines : dayLines;
  const overviewViewportKey = overviewMarkers
    .map(({ id, latitude, longitude }) => `${id}:${latitude}:${longitude}`)
    .join("|");
  const dayRouteViewportKey = mapMarkers
    .map(({ id, latitude, longitude }) => `${id}:${latitude}:${longitude}`)
    .join("|");
  const compactComparisonViewportKey = compactMapMarkers
    .map(({ id, latitude, longitude }) => `${id}:${latitude}:${longitude}`)
    .join("|");

  function selectMarker(itemId?: string) {
    if (mapMode === "comparison") return;
    if (!itemId) {
      setSelectedItemId(undefined);
      return;
    }
    workspace.days.some((day, row) => {
      const item = day.items.find(({ id }) => id === itemId);
      if (!item) return false;
      if (mapMode === "day_route" && day.id !== dayRoute.activeDay?.id) {
        setSelectedItemId(item.id);
        return true;
      }
      const coordinate = {
        row,
        column: categories.findIndex(({ types }) =>
          types.includes(
            day.items.find(({ id }) => id === flightEndpointParentId(item))?.type ?? item.type,
          ),
        ),
      };
      setSelectionAnchor(coordinate);
      setSelectionEnd(coordinate);
      setSelectedItemId(item.id);
      return true;
    });
  }

  function changeMapMode(mode: PlannerMapMode, comparisonScope?: PlannerComparisonScope) {
    if (
      mode === mapMode &&
      (mode !== "comparison" || !comparisonScope || comparisonScope === comparisonReturnMode)
    )
      return;
    if (mode === "comparison" && comparison.blockingReason) return;
    if (mode === "comparison") {
      const returnMode = comparisonScope ?? (mapMode === "day_route" ? "day_route" : "overview");
      captureBrowserProductEvent(
        "variant_comparison_viewed",
        {
          comparison_scope: returnMode === "day_route" ? "day" : "trip",
          operation_id: newTelemetryOperationId(),
          surface: "variant_comparison",
        },
        { actorType: persistence?.actorType ?? "authenticated" },
      );
      setComparisonReturnMode(returnMode);
      setComparisonDayNumber(
        returnMode === "day_route" ? dayRoute.activeDay?.day_number : undefined,
      );
    }
    if (mode !== "comparison")
      captureBrowserProductEvent(
        "route_view_changed",
        {
          operation_id: newTelemetryOperationId(),
          route_mode: "unset",
          route_view: mode === "day_route" ? "day" : "overview",
          surface: "route_panel",
        },
        { actorType: persistence?.actorType ?? "authenticated" },
      );
    setMapMode(mode);
    setSelectedItemId(undefined);
    if (mode === "comparison") return;
    setComparisonSheetOpen(false);
    setDecisionSummaryPanelOpen(false);
    setDecisionSummarySheetOpen(false);
    if (mode === "overview") setSelectedItemId(undefined);
  }

  return {
    mapEmptyState:
      mapMode === "comparison"
        ? !comparison.isLoading && !comparison.error && !mapMarkers.length
          ? {
              message: comparison.dayNumber
                ? `Visible route variants do not contain mappable Activity, Meal, Car rental, or Hotel stops for Day ${comparison.dayNumber}.`
                : "Visible route variants do not contain a mappable Activity city/town stage.",
              title: comparison.dayNumber
                ? `No Day ${comparison.dayNumber} routes to compare`
                : "No city/town stages to compare",
            }
          : undefined
        : mapMode === "overview"
          ? {
              message:
                "Add a saved place with city/town data to an Activity to map the trip overview.",
              title: "No mappable city/town stages yet",
            }
          : !mapMarkers.length
            ? {
                message:
                  "Add a saved place to an Activity, Meal, Car rental, or Hotel on this day.",
                title: "No eligible places",
              }
            : undefined,
    dayCityLayerAvailable: false,
    dayMapLayer,
    compactMapEmptyState:
      mapMode === "comparison" &&
      !comparison.isLoading &&
      !comparison.error &&
      !compactMapMarkers.length
        ? {
            message: comparison.dayNumber
              ? `Visible route variants do not contain mappable Activity, Meal, Car rental, or Hotel stops for Day ${comparison.dayNumber}.`
              : "Visible route variants do not contain a mappable Activity city/town stage.",
            title: comparison.dayNumber
              ? `No Day ${comparison.dayNumber} routes to compare`
              : "No city/town stages to compare",
          }
        : undefined,
    compactMapLines,
    compactMapMarkers,
    compactMapViewportKey:
      mapMode === "comparison"
        ? `comparison:${comparison.visiblePresentations.map(({ variantId: id }) => id).join(",")}:${compactComparisonViewportKey}`
        : undefined,
    comparison,
    comparisonSheetOpen,
    decisionSummary,
    decisionSummaryPanelOpen,
    decisionSummarySheetOpen,
    enterComparison: (scope?: PlannerComparisonScope) => {
      if (comparison.blockingReason) return;
      const returnMode = scope ?? (mapMode === "day_route" ? "day_route" : "overview");
      captureBrowserProductEvent(
        "variant_comparison_viewed",
        {
          comparison_scope: returnMode === "day_route" ? "day" : "trip",
          operation_id: newTelemetryOperationId(),
          surface: "variant_comparison",
        },
        { actorType: persistence?.actorType ?? "authenticated" },
      );
      setComparisonReturnMode(returnMode);
      setComparisonDayNumber(
        returnMode === "day_route" ? dayRoute.activeDay?.day_number : undefined,
      );
      setSelectedItemId(undefined);
      setMapMode("comparison");
      setComparisonSheetOpen(false);
      setDecisionSummaryPanelOpen(false);
      setDecisionSummarySheetOpen(false);
    },
    exitComparison: () => changeMapMode(comparisonReturnMode),
    mapLines,
    mapMode,
    mapMarkers,
    mapViewportKey:
      mapMode === "comparison"
        ? `comparison:${comparison.visiblePresentations.map(({ variantId: id }) => id).join(",")}:${dayRouteViewportKey}`
        : mapMode === "overview"
          ? `overview:${variantId}:${overviewViewportKey}`
          : `day-route:${variantId}:${dayRoute.activeDay?.id ?? "none"}:${dayMapLayer}:${dayRouteViewportKey}:${dayRoute.fitKey ?? "default"}`,
    overviewRoute,
    selectedMapItem,
    selectMarker,
    selectedItemId,
    setComparisonSheetOpen,
    setDecisionSummaryPanelOpen: (open: boolean) => {
      if (open && !decisionSummaryPanelOpen)
        captureBrowserProductEvent(
          "variant_comparison_summary_viewed",
          {
            comparison_scope: "summary",
            operation_id: newTelemetryOperationId(),
            surface: "variant_comparison",
          },
          { actorType: persistence?.actorType ?? "authenticated" },
        );
      setDecisionSummaryPanelOpen(open);
    },
    setDecisionSummarySheetOpen: (open: boolean) => {
      if (open && !decisionSummarySheetOpen)
        captureBrowserProductEvent(
          "variant_comparison_summary_viewed",
          {
            comparison_scope: "summary",
            operation_id: newTelemetryOperationId(),
            surface: "variant_comparison",
          },
          { actorType: persistence?.actorType ?? "authenticated" },
        );
      setDecisionSummarySheetOpen(open);
    },
    setMapModeFromSelection: (mode: PlannerMapMode) =>
      setMapMode((current) => (current === "comparison" ? current : mode)),
    setDayMapLayer: (layer: DayMapLayer) => {
      if (dayRoute.activeDay) setDayLayerState({ dayId: dayRoute.activeDay.id, layer });
      setSelectedItemId(undefined);
    },
    setSelectedItemId,
    setMapMode: changeMapMode,
  };
}
