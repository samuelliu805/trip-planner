"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, Images } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ownerAttachmentUrl } from "@/features/attachments/components/attachment-presentation";
import { T, useI18n } from "@/features/i18n/i18n-provider";
import { loadPlannerWorkspace } from "@/features/itinerary/actions";
import type { PlannerVariant } from "@/features/itinerary/types";
import type { ShareSettings } from "./public-share-settings";
import { ShareSettingSection } from "./public-share-setting-card";

export function DayPhotoPicker({
  variant,
  settings,
  onChange,
}: {
  variant?: PlannerVariant;
  settings: ShareSettings;
  onChange: (photos: Record<string, string>) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { data, isError, refetch } = useQuery({
    queryKey: ["share-photo-options", variant?.trip_id, variant?.id, settings.showNotes],
    enabled: Boolean(open && variant && settings.showAttachments),
    gcTime: 0,
    async queryFn() {
      const result = await loadPlannerWorkspace(variant!.trip_id, variant!.id);
      if (!result.data) throw new Error("Could not load photos.");
      return result.data.days
        .map((day) => ({
          id: day.id,
          number: day.day_number,
          photos: day.items.flatMap((item) =>
            item.type === "note" && !settings.showNotes
              ? []
              : (item.attachments ?? []).filter(
                  (a) => a.kind === "image" && a.status === "ready" && !a.draft && a.includeInShare,
                ),
          ),
        }))
        .filter((day) => day.photos.length);
    },
  });
  if (!variant) return null;
  const selected = settings.dayPhotos ?? {};
  const missing =
    data &&
    Object.entries(selected).some(
      ([id, ref]) =>
        !data.some((day) => day.id === id && day.photos.some((photo) => photo.publicRef === ref)),
    );
  function choose(dayId: string, ref?: string) {
    const photos = { ...selected };
    if (ref) photos[dayId] = ref;
    else delete photos[dayId];
    onChange(photos);
  }

  return (
    <ShareSettingSection title="Daily photos">
      {!settings.showAttachments ? (
        <p className="text-xs leading-5 text-muted-foreground">
          <T message="Turn on Attachments to choose photos. This also shares all attachments marked for sharing." />
        </p>
      ) : (
        <>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-full"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <Images aria-hidden="true" className="size-4" />
            <T message={open ? "Hide photo choices" : "Choose daily photos"} />
          </Button>
          {open && (
            <div className="min-w-0 space-y-3">
              {isError ? (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => void refetch()}
                >
                  <T message="Retry" />
                </Button>
              ) : (
                <p className="text-xs leading-5 text-muted-foreground">
                  <T
                    message={
                      !data
                        ? "Loading photos…"
                        : data.length
                          ? "Choose one shared photo per day. Automatic follows your place photo setting."
                          : "Upload photos to itinerary items and mark them for sharing to see them here."
                    }
                  />
                </p>
              )}
              {missing && (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() =>
                    onChange(
                      Object.fromEntries(
                        data.flatMap((day) =>
                          day.photos.some((photo) => photo.publicRef === selected[day.id])
                            ? [[day.id, selected[day.id]]]
                            : [],
                        ),
                      ),
                    )
                  }
                >
                  <T message="Clear unavailable photos" />
                </Button>
              )}
              {data?.map((day) => (
                <fieldset className="min-w-0" key={day.id}>
                  <legend className="mb-2 text-sm font-medium">
                    {t("Day {day}", { day: day.number })}
                  </legend>
                  <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
                    {[undefined, ...day.photos].map((photo) => {
                      const active = selected[day.id] === photo?.publicRef;
                      const name = photo?.fileName ?? t("Automatic");
                      return (
                        <button
                          type="button"
                          key={photo?.publicRef ?? "auto"}
                          aria-pressed={active}
                          aria-label={name}
                          onClick={() => choose(day.id, photo?.publicRef)}
                          className="relative flex aspect-[4/3] min-h-11 min-w-0 items-center justify-center overflow-hidden rounded-lg border bg-muted text-xs aria-pressed:border-primary aria-pressed:ring-2 aria-pressed:ring-primary aria-pressed:ring-offset-1"
                        >
                          {photo ? (
                            // eslint-disable-next-line @next/next/no-img-element -- authenticated attachment thumbnail
                            <img
                              loading="lazy"
                              className="size-full object-cover"
                              src={ownerAttachmentUrl(variant.trip_id, photo.publicRef, true)}
                              alt={name}
                            />
                          ) : (
                            name
                          )}
                          {active && (
                            <Check
                              className="absolute right-1 top-1 size-4 rounded-full bg-primary p-0.5 text-primary-foreground"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>
              ))}
            </div>
          )}
        </>
      )}
    </ShareSettingSection>
  );
}
