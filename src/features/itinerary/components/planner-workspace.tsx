"use client";

import { PlannerOutboxProvider } from "../planner-outbox-provider";
import { T } from "@/features/i18n/i18n-provider";
import { LoaderCircle } from "lucide-react";
import { cloneElement, isValidElement, useMemo, useState } from "react";
import { useLocalPlanNavigation } from "../../variants/use-local-plan-navigation";

import { ArrangeActivitiesSheet } from "./arrange-activities-sheet";
import { PlannerClearCellsDialog } from "./planner-clear-cells-dialog";
import { PlannerEditorDock } from "./planner-editor-dock";
import { PlannerMatrix } from "./planner-matrix";
import {
  PlannerItemSaveFeedbackAlert,
  type PlannerItemSaveFeedback,
} from "./planner-item-save-feedback";
import { PlannerSheets } from "./planner-sheets";
import { PlannerToolbar } from "./planner-toolbar";
import { PlannerWorkspaceEventBoundary } from "./planner-workspace-event-boundary";
import type { PlannerWorkspaceProps } from "./planner-workspace-types";
import { usePlannerWorkspaceController } from "../hooks/use-planner-workspace-controller";
import { usePlannerViewportContainment } from "../hooks/use-planner-viewport-containment";
import { RouteVariantControls } from "../../variants/components/route-variant-controls";
import { planResearchContext } from "../../research/planner-context";
import { TripMobileTabBar } from "../../trips/components/trip-app-bar";
import { convertPlanCostBreakdown, planCostBreakdown, planCostSummary } from "../../research/money";
import { usePlannerViewTelemetry } from "../hooks/use-planner-view-telemetry";
import { usePlannerMapSheetHistory } from "../hooks/use-planner-map-sheet-history";
import { useExclusivePullUpPanel } from "@/components/ui/pull-up-panel";
import type { PlannerDay } from "../types";
import { useLiveTrip } from "@/features/trips/use-live-trip";
import type { Trip } from "@/platform/contracts/trips";

export function PlannerWorkspace(props: PlannerWorkspaceProps) {
  const trip = useLiveTrip(props.trip, !props.guestExperience);
  const navigation = useLocalPlanNavigation(props.initialWorkspace, props.initialVariants);
  const workspace = props.guestExperience ? props.initialWorkspace : navigation.workspace;
  const shareControls = isValidElement<{ activeVariantId: string; trip: Trip }>(props.shareControls)
    ? cloneElement(props.shareControls, { activeVariantId: workspace.variant.id, trip })
    : props.shareControls;
  return (
    <PlannerOutboxProvider
      key={workspace.variant.id}
      workspace={workspace}
      confirmedRead={workspace === props.initialWorkspace}
    >
      <PlannerWorkspaceVariant
        {...props}
        trip={trip}
        initialWorkspace={workspace}
        shareControls={shareControls}
        onNavigate={navigation.navigate}
      />
    </PlannerOutboxProvider>
  );
}

function PlannerWorkspaceVariant(
  props: PlannerWorkspaceProps & { onNavigate: (variantId: string) => boolean },
) {
  usePlannerViewportContainment();
  const c = usePlannerWorkspaceController(props);
  const mapSheet = usePlannerMapSheetHistory(c.setMapExpanded);
  useExclusivePullUpPanel("planner-map", c.mapExpanded, mapSheet.onOpenChange);
  usePlannerViewTelemetry(c.mapExpanded);
  const [itemSaveFeedback, setItemSaveFeedback] = useState<PlannerItemSaveFeedback>();
  const [dayToRemove, setDayToRemove] = useState<PlannerDay | null>(null);
  const activeItem =
    c.selectedItem ??
    (c.selectedCount === 1 && c.selectedItems.length === 1 ? c.selectedItems[0] : undefined);
  const researchContext =
    !props.guestExperience && c.selectedCount === 1
      ? planResearchContext(c.workspace.variant.id, c.activeDay, c.activeCategory, activeItem)
      : undefined;
  const rawCostLines = useMemo(
    () =>
      planCostBreakdown(
        c.projectedWorkspace.days.flatMap((day) =>
          day.items.map((item) => ({ ...item, dayNumber: day.day_number })),
        ),
      ),
    [c.projectedWorkspace.days],
  );
  const planCostLines = useMemo(
    () => convertPlanCostBreakdown(rawCostLines, props.trip.currency, props.exchangeRates),
    [props.exchangeRates, props.trip.currency, rawCostLines],
  );
  const costSummary = useMemo(
    () => planCostSummary(planCostLines, props.trip.currency, props.exchangeRates),
    [planCostLines, props.exchangeRates, props.trip.currency],
  );

  return (
    <PlannerWorkspaceEventBoundary
      historyDisabled={Boolean(c.editor) || c.mutating}
      onHistoryMove={() => setItemSaveFeedback(undefined)}
      clipboardPayload={c.clipboard.clipboardPayload}
      internalClipboard={c.clipboard.internalClipboard}
      onClearRequest={c.requestClearSelection}
      pastePayload={c.clipboard.pastePayload}
      selectedItemCount={c.selectedItems.length}
      setInteractionError={c.setInteractionError}
      setInternalClipboard={c.clipboard.setInternalClipboard}
    >
      {c.clipboard.requestPending ? (
        <div
          aria-live="polite"
          className="pointer-events-none fixed bottom-4 left-1/2 z-[80] flex -translate-x-1/2 items-center justify-center"
          role="status"
        >
          <div className="flex items-center gap-2 rounded-full border bg-background px-4 py-2.5 text-sm font-medium shadow-lg">
            <LoaderCircle aria-hidden="true" className="size-4 animate-spin text-primary" />
            <T message={" Updating selected cells… "} />
          </div>
        </div>
      ) : null}
      <PlannerItemSaveFeedbackAlert
        feedback={itemSaveFeedback}
        onDismiss={() => setItemSaveFeedback(undefined)}
        onView={(item) => {
          setItemSaveFeedback(undefined);
          c.setEditor(null);
          c.setDraftItem(null);
          c.interactions.focusSavedItem(item);
        }}
      />
      <PlannerToolbar
        activeCategory={c.activeCategory}
        activeCellAtCapacity={c.activeCellAtCapacity}
        activeDay={c.selectedDay ?? c.activeDay}
        clearItemCount={c.selectedItems.length}
        clearPending={c.clearPending}
        copyPreviousDay={c.clipboard.copyPreviousDay}
        copySelectionToClipboard={c.clipboard.copySelectionToClipboard}
        dayMutationPending={c.dayMutationPending}
        dayToRemove={dayToRemove}
        deleteError={props.deleteError}
        fillLabel={c.fillLabel}
        fillThroughDay={c.workspace.days[c.selectionEnd.row]?.day_number}
        guestExperience={props.guestExperience}
        insertDay={c.insertDay}
        interactionError={c.interactionError}
        interactionConflict={c.interactionConflict}
        isFillDragging={c.isFillDragging}
        mutating={c.mutating}
        onArrangeActivities={(day) => c.setArrangeActivitiesRequest({ dayId: day.id })}
        onMapExpand={mapSheet.open}
        onReloadLatest={c.reloadLatestPlanner}
        pasteAvailableClipboard={c.clipboard.pasteAvailableClipboard}
        planCostLines={planCostLines}
        planCostSummary={costSummary}
        planDays={c.projectedWorkspace.days}
        removeDay={c.removeDay}
        requestClearSelection={c.requestClearSelection}
        requestPending={c.clipboard.requestPending}
        reloadPending={c.reloadPending}
        researchContext={researchContext}
        researchItems={props.initialResearchItems}
        researchSelections={props.initialResearchSelections}
        selectedCount={c.selectedCount}
        selectedItem={activeItem}
        setCopyDaysOpen={c.clipboard.setCopyDaysOpen}
        setDayToRemove={setDayToRemove}
        setEditor={c.setEditor}
        setInteractionError={c.setInteractionError}
        setSettingsOpen={c.setSettingsOpen}
        shareControls={props.shareControls}
        accountEmail={props.accountEmail}
        trip={props.trip}
        workspaceDayCount={c.projectedWorkspace.days.length}
        workspaceError={Boolean(c.workspaceError)}
        variantControls={
          props.guestExperience ? (
            <span className="block truncate text-sm font-extrabold sm:text-base">
              {props.trip.title}
            </span>
          ) : (
            <RouteVariantControls
              activeVariantId={c.workspace.variant.id}
              onNavigate={props.onNavigate}
              comparisonBlockingReason={c.map.comparison.blockingReason}
              onCompare={() => {
                c.map.enterComparison();
                mapSheet.open();
              }}
              title={props.trip.title}
              tripId={props.trip.id}
              variants={c.variants}
            />
          )
        }
        variantId={c.workspace.variant.id}
      />
      <PlannerEditorDock>
        <PlannerMatrix
          compactMapEmptyState={c.map.compactMapEmptyState}
          compactMapLines={c.map.compactMapLines}
          compactMapMarkers={c.map.compactMapMarkers}
          compactMapViewportKey={c.map.compactMapViewportKey}
          comparison={c.map.comparison}
          containerRef={c.containerRef}
          copyCell={c.clipboard.copyCellToClipboard}
          copyItem={c.clipboard.copyItemToClipboard}
          dayCityLayerAvailable={c.map.dayCityLayerAvailable}
          dayMapLayer={c.map.dayMapLayer}
          dayMutationPending={c.dayMutationPending}
          dayRoute={c.dayRoute}
          decisionSummary={c.map.decisionSummary}
          decisionSummaryPanelOpen={c.map.decisionSummaryPanelOpen}
          deleteItem={c.deleteItem}
          fillDragging={c.fillDragging}
          fillSourceRight={c.fillSourceRight}
          focusCell={c.interactions.focusCell}
          gridTemplate={c.gridTemplate}
          handleCellKey={c.interactions.handleCellKey}
          insertDay={c.insertDay}
          pasteClipboard={c.clipboard.pasteAvailableClipboard}
          requestClearCell={c.requestClearCell}
          requestRemoveDay={setDayToRemove}
          isFillDragging={c.isFillDragging}
          mapEmptyState={c.map.mapEmptyState}
          mapLines={c.map.mapLines}
          mapMarkers={c.map.mapMarkers}
          mapMode={c.map.mapMode}
          mapViewportKey={c.map.mapViewportKey}
          onComparisonSheetOpen={() => c.map.setComparisonSheetOpen(true)}
          onDayMapLayerChange={c.map.setDayMapLayer}
          onDecisionSummaryOpen={() => c.map.setDecisionSummaryPanelOpen(true)}
          onDecisionSummaryPanelClose={() => c.map.setDecisionSummaryPanelOpen(false)}
          onEditMapItem={c.editMapItem}
          onMapExpand={mapSheet.open}
          onReorder={(day) => c.setArrangeActivitiesRequest({ dayId: day.id })}
          onMapModeChange={c.changeMapModeAndSelection}
          onMapSelectionClear={c.selectMapMarker}
          onMarkerClick={c.selectMapMarker}
          openEditorFromDoubleClick={c.interactions.openEditorFromDoubleClick}
          overviewRoute={c.map.overviewRoute}
          selectedCount={c.selectedCount}
          selectedDayRow={c.selectedDayRow}
          selectedItemId={c.selectedItemId}
          selectedMapItem={c.map.selectedMapItem}
          selectionAnchor={c.selectionAnchor}
          selectionEnd={c.selectionEnd}
          selectionEndRef={c.selectionEndRef}
          selectDay={c.interactions.selectDay}
          selectItem={c.interactions.selectItem}
          selectContextCell={c.interactions.selectContextCell}
          setEditor={c.setEditor}
          setSelectionEnd={c.setSelectionEnd}
          setSplit={c.setSplit}
          split={c.split}
          startFill={c.interactions.startFill}
          startRangeSelection={c.interactions.startRangeSelection}
          startResize={c.interactions.startResize}
          tripTitle={props.trip.title}
          visibleSelectionBounds={c.visibleSelectionBounds}
          workspace={c.projectedWorkspace}
        />
        {props.guestExperience ? null : (
          <TripMobileTabBar
            active="plan"
            tripId={props.trip.id}
            variantId={c.workspace.variant.id}
          />
        )}
        <PlannerSheets
          compactMapEmptyState={c.map.compactMapEmptyState}
          compactMapLines={c.map.compactMapLines}
          compactMapMarkers={c.map.compactMapMarkers}
          compactMapViewportKey={c.map.compactMapViewportKey}
          comparison={c.map.comparison}
          comparisonSheetOpen={c.map.comparisonSheetOpen}
          copyDaysOpen={c.clipboard.copyDaysOpen}
          copyPending={c.clipboard.requestPending}
          dayCityLayerAvailable={c.map.dayCityLayerAvailable}
          dayMapLayer={c.map.dayMapLayer}
          dayRoute={c.dayRoute}
          decisionSummary={c.map.decisionSummary}
          decisionSummarySheetOpen={c.map.decisionSummarySheetOpen}
          defaultCurrency={props.trip.currency}
          editor={c.editor}
          mapEmptyState={c.map.mapEmptyState}
          mapExpanded={c.mapExpanded}
          mapLines={c.map.mapLines}
          mapMarkers={c.map.mapMarkers}
          mapMode={c.map.mapMode}
          mapViewportKey={c.map.mapViewportKey}
          onComparisonSheetOpenChange={(open) => {
            c.map.setComparisonSheetOpen(open);
            if (open) c.map.setDecisionSummarySheetOpen(false);
          }}
          onCopyDaysOpenChange={c.clipboard.setCopyDaysOpen}
          onCopyToSelectedDays={() => void c.clipboard.copyToSelectedDays()}
          onDayMapLayerChange={c.map.setDayMapLayer}
          onDecisionSummarySheetOpenChange={(open) => {
            c.map.setDecisionSummarySheetOpen(open);
            if (open) c.map.setComparisonSheetOpen(false);
          }}
          onEditMapItem={c.editMapItem}
          onEditorClose={() => {
            c.setEditor(null);
            c.setDraftItem(null);
          }}
          onEditorDraftChange={c.setDraftItem}
          onInteractionError={c.setInteractionError}
          onItemSaveFeedback={setItemSaveFeedback}
          onMapExpandedChange={(open) => {
            mapSheet.onOpenChange(open);
            if (
              !open &&
              c.map.mapMode === "comparison" &&
              !c.map.comparisonSheetOpen &&
              !c.map.decisionSummarySheetOpen
            )
              c.map.exitComparison();
          }}
          onMapModeChange={c.changeMapModeAndSelection}
          onMapSelectionClear={c.selectMapMarker}
          onMarkerClick={c.selectMapMarker}
          onSettingsOpenChange={c.setSettingsOpen}
          onTargetDaysChange={c.clipboard.setTargetDays}
          overviewRoute={c.map.overviewRoute}
          selectedItem={c.map.selectedMapItem}
          selectionSourceDayId={c.workspace.days[c.visibleSelectionBounds.top]?.id}
          settings={props.settings}
          settingsOpen={c.settingsOpen}
          shareAttachmentsEnabled={props.shareAttachmentsEnabled}
          targetDays={c.clipboard.targetDays}
          tripId={props.trip.id}
          unavailableTransportModes={c.unavailableTransportModes}
          workspace={c.workspace}
        />
      </PlannerEditorDock>
      <PlannerClearCellsDialog
        conflict={c.interactionConflict}
        error={c.interactionError}
        itemCount={c.clearTargetItems.length}
        onCancel={() => c.setClearTargetItems([])}
        onConfirm={() => void c.confirmClearSelection()}
        onReloadLatest={c.reloadLatestPlanner}
        pending={c.clearPending}
        reloadPending={c.reloadPending}
      />
      <ArrangeActivitiesSheet
        conflict={c.interactionConflict}
        day={c.arrangeActivitiesDay}
        initialMovingItemId={c.arrangeActivitiesRequest?.initialMovingItemId}
        key={`${c.arrangeActivitiesRequest?.dayId ?? "closed"}:${c.arrangeActivitiesRequest?.initialMovingItemId ?? "manual"}`}
        onCommit={c.reorderItems}
        onInitialPlacementComplete={() => c.setArrangeActivitiesRequest(undefined)}
        onOpenChange={(open) => {
          if (!open) c.setArrangeActivitiesRequest(undefined);
        }}
        open={Boolean(c.arrangeActivitiesRequest)}
        onReloadLatest={c.reloadLatestPlanner}
        pending={c.itemOrderPending}
        reloadPending={c.reloadPending}
      />
    </PlannerWorkspaceEventBoundary>
  );
}
