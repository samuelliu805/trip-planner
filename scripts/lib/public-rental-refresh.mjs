import assert from "node:assert/strict";
import { parisPublicItinerary } from "../../src/features/landing/landing-public-fixture.ts";

export async function verifyRentalRefresh({ app, page, token }) {
  const fixture = structuredClone(parisPublicItinerary);
  Object.assign(fixture.settings, {
    templateId: "ethereal",
    templateVersion: 1,
    defaultView: "overview",
    showMapRoutes: false,
    showPlacePhotos: false,
  });
  const rental = {
    title: "Pickup",
    type: "car_rental",
    sortOrder: 5,
    ref: "3".repeat(64),
    carRental: { action: "pickup" },
  };
  const museum = fixture.days[0].items[2];
  fixture.days[0].items.push(rental);
  app.setFixture(fixture);
  const overview = page.locator("#public-overview-panel");
  async function order() {
    await page.locator('.public-itinerary-shell[data-public-reader-ready="true"]').waitFor();
    await overview.waitFor({ state: "visible" });
    return overview
      .locator(".edition-overview-stops [data-public-item-ref]")
      .evaluateAll(
        (nodes, refs) =>
          nodes.map((n) => n.dataset.publicItemRef).filter((ref) => refs.includes(ref)),
        [rental.ref, museum.ref],
      );
  }
  await page.goto(`${app.baseUrl}/share/${token}`);
  assert.deepEqual(await order(), [museum.ref, rental.ref]);
  rental.sortOrder = 0;
  museum.title = "Updated museum";
  app.setFixture(fixture);
  await page.reload();
  assert.deepEqual(await order(), [rental.ref, museum.ref]);
  await overview.getByText(museum.title).waitFor();
}
