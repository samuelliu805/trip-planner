import assert from "node:assert/strict";
import { parisPublicItinerary } from "../../src/features/landing/landing-public-fixture.ts";

export async function verifyTableMap({ page, app, token }) {
  const fixture = structuredClone(parisPublicItinerary);
  Object.assign(fixture.settings, {
    templateId: "ethereal",
    showMapRoutes: true,
    showPlacePhotos: false,
  });
  fixture.days = fixture.days.slice(0, 2);
  const [first, last] = fixture.days;
  const activity = first.items.find((item) => item.type === "activity");
  const stop = (index, title, localityName, latitude, longitude, type = "activity") => ({
    ...activity,
    ref: String(index).repeat(64),
    title,
    type,
    sortOrder: index,
    place: { displayName: title, localityName, countryCode: "JP", latitude, longitude },
  });
  first.items = [stop(1, "Overnight hotel", "Date", 42.62, 141.02, "hotel")];
  last.items = [
    stop(2, "Campus statue", "Sendai", 38.254, 140.874),
    stop(3, "Local restaurant", "Sendai", 38.259, 140.879, "meal"),
    stop(4, "Sendai airport", undefined, 38.14, 140.917),
  ];
  app.setFixture(fixture);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`${app.baseUrl}/share/${token}?view=table`);
  const map = page.locator(".public-map-canvas:visible");
  const pins = map.locator("[data-mock-google-marker]");
  const pin = (name) => map.getByRole("button", { name: new RegExp(name) });
  await pin("Local restaurant").waitFor();
  assert.equal(await pins.count(), 4);
  for (const item of [...first.items, ...last.items]) assert.ok(await pin(item.title).isVisible());
  const overview = page.getByRole("tab", { name: "Overview" });
  await overview.click();
  await pin("Date City").waitFor();
  assert.equal(await pins.count(), 2);
  await page.getByRole("tab", { name: "Table" }).click();
  await pin("Sendai airport").waitFor();
  // Overlapping mock pins must still support keyboard selection and focus.
  await pin("Local restaurant").press("Enter");
  await page.waitForFunction(
    (ref) =>
      document.activeElement?.closest("[data-public-item-ref]")?.dataset.publicItemRef === ref,
    last.items[1].ref,
  );
  assert.equal(await pins.count(), 4);
  await page.getByRole("button", { name: "Day route", exact: true }).click();
  await page.getByRole("button", { name: "Whole trip", exact: true }).click();
  await pin("Sendai airport").waitFor();
}
