import assert from "node:assert/strict";
import test from "node:test";
import {
  editorialDaySections,
  meaningfulText,
  publicDisplayItinerary,
  publicItemAttachments,
} from "./editorial-presentation.ts";
import { publicLocalityLabels } from "./public-locality-labels.ts";
import { publicDayCityLabel } from "./presentation.ts";
import { derivePublicOverviewStages } from "./public-overview-map-model.ts";
import { publicItinerarySchema } from "./schema.ts";
import { parisPublicItinerary } from "../landing/landing-public-fixture.ts";
import { publicOverviewDaySections } from "./public-overview-presentation.ts";
import { publicTimelineDayPresentation } from "./public-timeline-presentation.ts";
import { buildPublicMarkers, publicDayRoutePlan, publicTableMarkers } from "./public-map-model.ts";

for (const notes of [undefined, null, "", "  \n\t "]) {
  test(`absent or blank text (${String(notes)}) remains a normal itinerary`, () => {
    const raw = structuredClone(parisPublicItinerary);
    const optional = { notes };
    Object.assign(raw.metadata, { description: notes });
    for (const day of raw.days) {
      Object.assign(day, optional);
      for (const item of day.items) Object.assign(item, optional);
    }
    const itinerary = publicItinerarySchema.parse(raw);
    assert.equal(meaningfulText(itinerary.metadata.description), undefined);
    const shown = publicDisplayItinerary(itinerary);
    assert.equal(shown.trip.dayCount, 4);
    assert.equal(shown.days.length, 3);
    assert.ok(shown.days.every((day) => !day.notes && day.items.every((item) => !item.notes)));
    assert.deepEqual(
      editorialDaySections(shown.days[0]).plans.map((item) => item.title),
      ["Marriott Rive Gauche", "Louvre Museum", "Le Comptoir du Relais"],
    );
  });
}

test("attachment images stay documents, manual order is stable, and notes are preserved verbatim", () => {
  const itinerary = publicItinerarySchema.parse(parisPublicItinerary);
  itinerary.days[0].notes = "  Owner's actual note\nsecond line  ";
  itinerary.days[0].items[2].media = [
    {
      id: "a".repeat(64),
      source: "attachment",
      kind: "image",
      label: "Booking confirmation.png",
      mimeType: "image/png",
      byteSize: 100,
      url: "/api/share/11111111-1111-4111-8111-111111111111/assets/" + "a".repeat(64),
    },
  ];
  itinerary.days[0].dayPhotoRef = "a".repeat(64);
  itinerary.days[1].dayPhotoRef = "a".repeat(64);
  const before = structuredClone(itinerary);
  const shown = publicDisplayItinerary(itinerary);
  assert.equal(shown.days[0].dayPhotoRef, undefined);
  assert.equal(shown.days[1].dayPhotoRef, undefined);
  assert.equal(shown.days[0].notes, itinerary.days[0].notes);
  assert.equal(publicItemAttachments(shown.days[0].items[2]).length, 1);
  itinerary.settings.showNotes = false;
  itinerary.settings.showAttachments = false;
  const privateDisplay = publicDisplayItinerary(itinerary);
  assert.equal(privateDisplay.days[0].dayPhotoRef, undefined);
  assert.equal(privateDisplay.days[0].notes, undefined);
  assert.equal(publicItemAttachments(privateDisplay.days[0].items[2]).length, 0);
  assert.deepEqual(itinerary.days, before.days);
});

test("oversized note continuations preserve Unicode, original references, order, and full text", async () => {
  const { splitOversizedTimelineDay } = await import("./long-image/continuation.ts");
  const day = structuredClone(parisPublicItinerary.days[0]);
  const note = "旅行🧳\n".repeat(1000);
  const original = { ...day, notes: undefined, items: [{ ...day.items[2], notes: note }] };
  const parts = splitOversizedTimelineDay(original)!;
  assert.equal(
    parts
      .flatMap((part) => part.items)
      .map((item) => item.notes)
      .join(""),
    note,
  );
  assert.ok(parts.every((part) => part.items[0].ref === original.items[0].ref));
  assert.equal(original.items[0].notes, note);
  const dayNoteParts = splitOversizedTimelineDay({ ...day, items: [], notes: note })!;
  assert.equal(dayNoteParts.map((part) => part.notes).join(""), note);
  const itemParts = splitOversizedTimelineDay(day)!;
  assert.deepEqual(
    itemParts.flatMap((part) => part.items).map((item) => item.ref),
    day.items.map((item) => item.ref),
  );
});

test("city covers prefer published scenic anchors and preserve saved city fallbacks", async () => {
  const { withPublicCityPhotos } = await import("./public-city-photos.ts");
  const itinerary = publicItinerarySchema.parse(structuredClone(parisPublicItinerary));
  itinerary.settings.showPlacePhotos = true;
  itinerary.days.forEach((day) =>
    day.items.forEach((item) => {
      if (item.type === "activity" && item.place)
        item.place.googlePlaceId = `saved-poi-${day.dayNumber}`;
    }),
  );
  const sources = itinerary.days.map((day) => ({
    dayRef: day.ref,
    ref: String(day.dayNumber).repeat(64),
    googlePlaceId: `saved-city-${day.city}`,
    name: day.city!,
  }));
  const selected = withPublicCityPhotos(itinerary, sources);
  assert.equal(selected.days[0].photoSource?.googlePlaceId, "saved-poi-1");
  assert.equal(
    selected.days[1].photoSource,
    undefined,
    "A repeated city uses its already saved POI.",
  );
  assert.equal(selected.days[2].photoSource?.googlePlaceId, "saved-poi-3");
  assert.equal(
    selected.days[1].cityPhotoSource?.googlePlaceId,
    "saved-city-Paris",
    "A repeated-city POI does not replace the actual town source for the trip cover.",
  );
  assert.ok(
    itinerary.days.every((day) => !day.photoSource),
    "Selection never mutates the published snapshot.",
  );
  assert.equal(
    withPublicCityPhotos(itinerary, []).days[0].photoSource?.googlePlaceId,
    "saved-poi-1",
  );
  const withoutPoi = structuredClone(itinerary);
  withoutPoi.days[1].items.forEach((item) => {
    if (item.place) delete item.place.googlePlaceId;
  });
  assert.equal(
    withPublicCityPhotos(withoutPoi, sources).days[1].photoSource?.googlePlaceId,
    "saved-city-Paris",
  );
  itinerary.settings.showPlacePhotos = false;
  assert.equal(withPublicCityPhotos(itinerary, sources), itinerary);
});

test("published accommodation cities supply photos while hotels and airport POIs cannot", async () => {
  const { withPublicCityPhotos } = await import("./public-city-photos.ts");
  const itinerary = publicItinerarySchema.parse(structuredClone(parisPublicItinerary));
  itinerary.settings.showPlacePhotos = true;
  const hotel = itinerary.days[0].items.find((item) => item.type === "hotel")!;
  hotel.place!.displayName = hotel.place!.localityName = "Paris";
  hotel.place!.googlePlaceId = "saved-overnight-city";
  assert.equal(
    withPublicCityPhotos(itinerary, []).days[0].cityPhotoSource?.googlePlaceId,
    "saved-overnight-city",
  );
  assert.equal(withPublicCityPhotos(itinerary, []).days[0].photoSource?.ref, hotel.ref);
  hotel.place!.displayName = "A specific hotel";
  assert.equal(withPublicCityPhotos(itinerary, []).days[0].cityPhotoSource, undefined);
  hotel.place!.displayName = "Paris";
  hotel.type = "activity";
  assert.equal(withPublicCityPhotos(itinerary, []).days[0].cityPhotoSource, undefined);
  hotel.type = "hotel";
  itinerary.settings.showPlacePhotos = false;
  assert.equal(withPublicCityPhotos(itinerary, []).days[0].cityPhotoSource, undefined);
});

test("standalone notes remain separate from every plan list, ordinal, count and map route", () => {
  const source = publicItinerarySchema.parse(parisPublicItinerary);
  const day = source.days[0];
  const plansBefore = editorialDaySections(day).plans.map(({ ref }) => ref);
  const note = {
    ...day.items[2],
    ref: "9".repeat(64),
    type: "note" as const,
    title: "Remember your passport",
    notes: "Keep a copy in your bag.",
    sortOrder: 0,
    place: {
      displayName: "A related place",
      latitude: 48.85,
      longitude: 2.35,
    },
  };
  day.items.unshift(note);
  assert.deepEqual(
    editorialDaySections(day).plans.map(({ ref }) => ref),
    plansBefore,
  );
  assert.deepEqual(editorialDaySections(day).notes, [note]);
  const overview = publicOverviewDaySections(day);
  assert.equal(overview.cards.length, plansBefore.length);
  assert.deepEqual(
    overview.cards.map(({ order }) => order),
    [1, 2, 3],
  );
  assert.deepEqual(overview.notes, [note]);
  const timeline = publicTimelineDayPresentation(day);
  assert.equal(timeline.nodes.length, plansBefore.length);
  assert.deepEqual(
    timeline.nodes.map(({ ordinal }) => ordinal),
    [1, 2, 3],
  );
  assert.deepEqual(timeline.notes, [note]);
  assert.ok(publicDayRoutePlan(source, day.ref).items.every(({ type }) => type !== "note"));
  assert.ok(buildPublicMarkers(source).every(({ itemIds }) => !itemIds.includes(note.ref)));
  const original = structuredClone(source);
  source.settings.showNotes = false;
  const display = publicDisplayItinerary(source);
  assert.ok(display.days[0].items.every(({ type }) => type !== "note"));
  assert.deepEqual(source.days, original.days, "Published note data stays intact.");
});

test("Japanese Date is a municipality in headings, overnight departures and map stages, never a text replacement", () => {
  const trip = structuredClone(parisPublicItinerary);
  trip.days = trip.days.slice(0, 2);
  trip.metadata.coverCities = ["Chitose", "Date"];
  trip.citySequence[0].name = "Date";
  const [first, second] = trip.days;
  const hotel = first.items[1];
  const pickup = first.items[2];
  first.items = [pickup, hotel];
  pickup.sortOrder = 0;
  hotel.sortOrder = 1;
  first.localities = ["Chitose", "Date"];
  first.city = "Date";
  pickup.title = "Date";
  Object.assign(pickup.place!, {
    countryCode: "JP",
    localityName: "Chitose",
    latitude: 42.79,
    longitude: 141.68,
  });
  Object.assign(hotel.place!, {
    countryCode: "JP",
    localityName: "Date",
    latitude: 42.62,
    longitude: 141.02,
    address: "Date, Hokkaido",
  });
  second.items = [second.items.find((i) => i.type === "activity")!];
  Object.assign(second.items[0].place!, {
    countryCode: "JP",
    localityName: "Tōyako",
    latitude: 42.56,
    longitude: 140.8,
  });
  const original = structuredClone(trip);
  const zh = publicDisplayItinerary(publicLocalityLabels(trip, "zh-CN"));
  assert.equal(publicDayCityLabel(zh.days[0]), "千岁市 → 伊达市");
  assert.equal(publicDayCityLabel(zh.days[1]), "伊达市 → 洞爷湖町");
  assert.deepEqual(
    derivePublicOverviewStages(zh).map((stage) => stage.title),
    ["千岁市", "伊达市", "洞爷湖町"],
  );
  assert.equal(zh.citySequence[0].name, "伊达市");
  assert.deepEqual(zh.metadata.coverCities, ["千岁市", "伊达市"]);
  assert.deepEqual(zh.days[0].localities, ["千岁市", "伊达市"]);
  assert.equal(zh.days[0].items[0].title, "Date");
  assert.equal(zh.days[0].items[1].place?.address, "Date, Hokkaido");
  const en = publicDisplayItinerary(publicLocalityLabels(trip, "en"));
  assert.equal(publicDayCityLabel(en.days[1]), "Date City → Tōyako");
  assert.deepEqual(trip, original);
  for (const countryCode of ["US", undefined]) {
    Object.assign(hotel.place!, { countryCode });
    assert.equal(publicLocalityLabels(trip, "zh-CN").days[0].city, "Date");
  }
});

test("the table map keeps Sendai places, merges exact repeat visits and supports same-day filtering", () => {
  const trip = publicItinerarySchema.parse(structuredClone(parisPublicItinerary));
  trip.days = trip.days.slice(0, 2);
  const first = trip.days[0],
    last = trip.days[1];
  const template = first.items.find((item) => item.type === "activity")!;
  const location = (
    id: number,
    title: string,
    latitude: number,
    longitude: number,
    localityName?: string,
  ) => ({
    ...template,
    ref: String(id).repeat(64),
    title,
    sortOrder: id,
    place: { countryCode: "JP", displayName: title, latitude, longitude, localityName },
  });
  first.items = [location(1, "Sendai airport arrival", 38.14, 140.917)];
  last.items = [
    location(2, "Campus statue", 38.254, 140.874, "Sendai"),
    { ...location(3, "Lunch", 38.259, 140.879, "Sendai"), type: "meal" },
    location(4, "Sendai airport departure", 38.14, 140.917),
  ];
  trip.citySequence = [];
  const before = structuredClone(trip);
  for (const locale of ["en", "zh-CN"] as const) {
    const markers = buildPublicMarkers(publicLocalityLabels(trip, locale), undefined, locale);
    const table = publicTableMarkers(markers);
    assert.equal(table.length, 3);
    assert.deepEqual(table[0].itemIds, [first.items[0].ref, last.items[2].ref]);
    assert.deepEqual(
      table.flatMap((m) => m.entries.map((e) => e.title)),
      ["Sendai airport arrival", "Sendai airport departure", "Campus statue", "Lunch"],
    );
    const day = publicTableMarkers(markers, new Set(last.items.map((item) => item.ref)));
    assert.deepEqual(
      day.flatMap((m) => m.itemIds),
      last.items.map((item) => item.ref),
    );
    assert.ok(markers.every((marker) => marker.itemIds.length === 1));
  }
  assert.deepEqual(trip, before);
});
