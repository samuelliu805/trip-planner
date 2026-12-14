import assert from "node:assert/strict";
import { parisPublicItinerary } from "../../src/features/landing/landing-public-fixture.ts";

export async function verifyDailyPhotos({ page, app, token, requests, svg }) {
  const ref = "a".repeat(64);
  const url = `/api/share/${token}/assets/${ref}`;
  const routePattern = `**${url}`;
  await page.route(routePattern, (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: svg }),
  );
  const before = { ...requests };
  try {
    for (const templateId of ["ethereal", "journal"]) {
      const fixture = structuredClone(parisPublicItinerary);
      Object.assign(fixture.settings, {
        templateId,
        showPlacePhotos: false,
        showAttachments: true,
        showMapRoutes: false,
      });
      const day = fixture.days[0];
      day.dayPhotoRef = ref;
      day.items[2].media = [
        {
          id: ref,
          source: "attachment",
          kind: "image",
          label: "Snow.png",
          mimeType: "image/png",
          byteSize: 100,
          url,
        },
      ];
      app.setFixture(fixture);
      await page.goto(`${app.baseUrl}/share/${token}?view=overview`);
      const panel = page.locator("#public-overview-panel");
      const upload = panel.locator('[data-photo-source="attachment"]');
      const img = upload.locator("img");
      await img.scrollIntoViewIfNeeded();
      await img.evaluate((el) => el.decode());
      assert.equal(await img.getAttribute("src"), url);
      assert.equal(await upload.locator("figcaption").count(), 0);
      assert.equal(
        await panel.locator('.edition-front [data-photo-source="attachment"]').count(),
        0,
      );
      day.items[2].media = [];
      app.setFixture(fixture);
      await page.reload();
      await panel.locator(".edition-overview-day-card").first().waitFor();
      assert.equal(await upload.count(), 0);
    }
    assert.equal(requests.resolve, before.resolve);
    assert.equal(requests.media, before.media);
  } finally {
    await page.unroute(routePattern);
  }
}
