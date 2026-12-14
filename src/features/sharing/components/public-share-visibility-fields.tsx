import type { ReactNode } from "react";
import { Localized } from "@/features/i18n/i18n-provider";
import type { ShareSettings } from "./public-share-settings";
import { ShareSettingOption, ShareSettingSection } from "./public-share-setting-card";

function VisibilityGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-sm leading-5 font-medium text-muted-foreground">
        <Localized value={title} />
      </legend>
      {children}
    </fieldset>
  );
}

export function PublicShareVisibilityFields({
  onSettingChange,
  settings,
}: {
  onSettingChange: <Key extends keyof ShareSettings>(key: Key, value: ShareSettings[Key]) => void;
  settings: ShareSettings;
}) {
  const showGooglePlacePhotoSetting = process.env.NEXT_PUBLIC_APP_REGION !== "cn";

  return (
    <ShareSettingSection title="Visibility and permissions">
      <VisibilityGroup title="Page content">
        <div
          aria-label="Content included in the shareable page"
          data-i18n-aria-label={"Content included in the shareable page"}
          className="grid min-w-0 grid-cols-2 gap-x-2 gap-y-2 min-[1200px]:gap-y-0"
          role="group"
        >
          <ShareSettingOption
            checked={settings.showAttachments}
            label="Attachments"
            onCheckedChange={(value) => onSettingChange("showAttachments", value)}
          />
          <ShareSettingOption
            checked={settings.showMapRoutes}
            label="Maps and routes"
            onCheckedChange={(value) => onSettingChange("showMapRoutes", value)}
          />
          <ShareSettingOption
            checked={settings.showNotes}
            label="Notes"
            onCheckedChange={(value) => onSettingChange("showNotes", value)}
          />
          {showGooglePlacePhotoSetting ? (
            <ShareSettingOption
              checked={settings.showPlacePhotos}
              label="Place photos from Google"
              onCheckedChange={(value) => onSettingChange("showPlacePhotos", value)}
            />
          ) : null}
          <ShareSettingOption
            checked={settings.showQuickActionLinks}
            label="Action links"
            onCheckedChange={(value) => onSettingChange("showQuickActionLinks", value)}
          />
        </div>
      </VisibilityGroup>

      <VisibilityGroup title="Trip details">
        <div className="grid min-w-0 grid-cols-2 gap-x-2 gap-y-2 min-[1200px]:gap-y-0" role="group">
          <ShareSettingOption
            checked={settings.showTimes}
            label="Times"
            onCheckedChange={(value) => onSettingChange("showTimes", value)}
          />
          <ShareSettingOption
            checked={settings.showAddresses}
            label="Exact addresses"
            onCheckedChange={(value) => onSettingChange("showAddresses", value)}
          />
        </div>
      </VisibilityGroup>

      <VisibilityGroup title="Visitor tools">
        <div className="grid min-w-0 grid-cols-2 gap-x-2 gap-y-2 min-[1200px]:gap-y-0" role="group">
          <ShareSettingOption
            checked={settings.allowRouteExplore}
            label="Route exploration"
            onCheckedChange={(value) => onSettingChange("allowRouteExplore", value)}
          />
          <ShareSettingOption
            checked={settings.allowLongImageDownload}
            label="Image downloads"
            onCheckedChange={(value) => onSettingChange("allowLongImageDownload", value)}
          />
        </div>
      </VisibilityGroup>
    </ShareSettingSection>
  );
}
