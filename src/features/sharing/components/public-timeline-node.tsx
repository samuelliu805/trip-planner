"use client";

import { endpointLabel } from "@/features/itinerary/flight-endpoints";
import { Localized, useI18n } from "@/features/i18n/i18n-provider";

import type { PublicTimelineNodePresentation } from "../public-timeline-presentation";
import { PublicItemIcon, publicItemTypeLabels } from "./public-item-icon";
import { PublicItemMediaGallery } from "./public-item-media";
import { PublicQuickActions } from "./public-quick-actions";

export function PublicTimelineNode({
  node,
  onSelect,
  selected,
}: {
  node: PublicTimelineNodePresentation;
  onSelect: () => void;
  selected: boolean;
}) {
  const { t } = useI18n();
  const { item } = node;
  const title = item.type === "car_rental" ? t(item.title) : item.title;
  const category = item.flightEndpoint
    ? endpointLabel(item.flightEndpoint.role, item.flightEndpoint.mode)
    : publicItemTypeLabels[item.type];
  const schedule =
    (item.flightEndpoint?.date
      ? `${item.flightEndpoint.date}${item.startTime ? ` · ${item.startTime.slice(0, 5)}` : ""}`
      : item.scheduleLabel) ??
    (item.startTime && item.endTime
      ? `${item.startTime.slice(0, 5)}–${item.endTime.slice(0, 5)}`
      : undefined);
  const place = item.place?.localityName ?? item.place?.displayName;
  const typeClass = item.type === "car_rental" ? "rental" : item.type;

  return (
    <li className={`public-timeline-node timeline-node-v4 ${typeClass}`}>
      <span className={`timeline-node-key-v4 ${item.startTime ? "is-time" : "is-order"}`}>
        {node.gutterLabel}
      </span>
      <span className="timeline-node-axis-v4" aria-hidden="true">
        <span className="timeline-node-dot-v4">
          <PublicItemIcon className="size-3.5" type={item.type} />
        </span>
      </span>
      <div className="timeline-node-column-v4">
        <div className={`timeline-node-content-v4 ${selected ? "is-selected" : ""}`}>
          <button
            aria-current={selected ? "true" : undefined}
            aria-label={t("Focus map on {item}", { item: title })}
            className="public-item-focus timeline-node-topline-v4"
            data-public-item-ref={item.ref}
            onClick={onSelect}
            type="button"
          >
            <span aria-hidden="true" className="timeline-node-mobile-label-v4">
              <span className="timeline-node-mobile-key-v4">{node.gutterLabel}</span>
              <span className="timeline-node-mobile-type-v4">
                <Localized value={category} />
              </span>
            </span>
            <span className="timeline-node-copy-v4">
              <span className="timeline-node-title-v4">{title}</span>
              {schedule || place ? (
                <span className="timeline-node-meta-v4">
                  {[schedule, place].filter(Boolean).join(" · ")}
                </span>
              ) : null}
              {item.notes ? (
                <span className="timeline-node-meta-v4 line-clamp-2 whitespace-pre-wrap">
                  {item.notes}
                </span>
              ) : null}
            </span>
            <span className="timeline-node-type-v4">
              <Localized value={category} />
            </span>
          </button>
          <PublicItemMediaGallery media={node.media} variant="timeline" />
          <PublicQuickActions item={item} quiet />
        </div>
      </div>
    </li>
  );
}
