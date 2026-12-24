import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { plannerResearchCategory } from "./planner-context.ts";
import { defaultJourneyIdeaName } from "./default-name.ts";
import { clonedVariantName } from "../variants/default-name.ts";

test("automatic idea names include every connection and the first date while clones use unique source names", () => {
  const segments = [
    { origin: "SHA", destination: "HKG", departureDate: "2027-02-02" },
    { origin: "HKG", destination: "AKL", departureDate: "2027-02-03" },
    { origin: "AKL", destination: "SHA", departureDate: "2027-02-12" },
  ];
  assert.equal(
    defaultJourneyIdeaName({ segments, journeyType: "round_trip" }),
    "SHA → HKG → AKL → SHA Feb 2 2027",
  );
  assert.equal(
    defaultJourneyIdeaName({ segments: [segments[0], segments[1]], journeyType: "one_way" }),
    "SHA → HKG → AKL Feb 2 2027",
  );
  assert.equal(
    defaultJourneyIdeaName({ segments, journeyType: "multi_city" }),
    "SHA → HKG → AKL → SHA Feb 2 2027",
  );
  assert.equal(
    defaultJourneyIdeaName({
      origin: "SHA",
      destination: "AKL",
      departureDate: "2027-02-02",
      journeyType: "round_trip",
    }),
    "SHA ↔ AKL Feb 2 2027",
  );
  assert.equal(
    defaultJourneyIdeaName({
      segments: [{ ...segments[0], destination: "AKL" }, segments[2]],
      journeyType: "round_trip",
    }),
    "SHA ↔ AKL Feb 2 2027",
  );
  assert.equal(defaultJourneyIdeaName({ origin: "SHA", destination: "AKL" }), "SHA → AKL");
  assert.equal(clonedVariantName("My Plan", []), "My Plan 1");
  assert.equal(
    clonedVariantName("My Plan", [{ name: "my plan 1" }, { name: "My Plan 3" }]),
    "My Plan 2",
  );
  const long = "x".repeat(80);
  assert.equal(clonedVariantName(long, []), "x".repeat(78) + " 1");
  assert.equal(clonedVariantName(long, [{ name: "x".repeat(78) + " 1" }]), "x".repeat(78) + " 2");
});
import {
  bookingSearchDetails,
  bookingSitesForCategory,
  bookingSitesForItem,
} from "./booking-sites.ts";
import { bookingProviderWebUrl } from "./booking-site-web-links.ts";
import { bookingStayWebUrl } from "./booking-site-stay-links.ts";
import { customSchemeFallbackDelay, isBookingAppDevice } from "./components/open-app-deep-link.ts";
import { translateMessage } from "../i18n/translate.ts";
import {
  changeSegmentDepartureDate,
  defaultFlightArrivalDate,
  initialResearchSegments,
} from "./journey.ts";
import { researchDecisionSlotKey } from "./decision-slot.ts";
import {
  convertPlanCostBreakdown,
  formatMoney,
  knownCostFromBreakdown,
  planCostBreakdown,
  planCostSummary,
  sortResearchItems,
} from "./money.ts";
import { parseEcbReferenceRates } from "./exchange-rate-parser.ts";

test("original Plan prices display the currency code once without an additional symbol", () => {
  const cny = formatMoney(7724, "CNY", "code");
  assert.match(cny, /CNY/);
  assert.doesNotMatch(cny, /¥|CN¥/);
  assert.equal(cny.match(/CNY/g)?.length, 1);
  assert.match(cny, /7,724\.00/);
  assert.match(formatMoney(0, "CNY", "code"), /0\.00/);
  assert.match(formatMoney(1152.06, "USD"), /1,152\.06/);
});
import { addIsoDateDays, firstPresentIsoDate } from "./date-range.ts";
import { rentalReturnsToPickup } from "./rental-return.ts";
import { deriveOptionImpact } from "./option-impact.ts";
import { researchDraftCanSave, researchItemInputFromForm } from "./research-item-form-values.ts";
import {
  emptyIdeaVariantPlacement,
  initialIdeaVariantPlacement,
  ideaOrderCandidates,
  placementReady,
} from "./idea-variant-placement.ts";
import {
  isReadyToCompare,
  missingComparisonFields,
  researchContextLabel,
  stayNightCount,
  stayPerNightPrice,
} from "./readiness.ts";
import { createResearchItemSchema } from "./schema.ts";
import { researchItemFormSteps, researchItemPriceStep } from "./research-item-form-steps.ts";
import { airportPlaceQuery } from "../places/airport-place-query.ts";
import type { ResearchItem, ResearchPlanItem, ResearchPlanSnapshot } from "./types.ts";
import {
  anchoredPlanDateChange,
  missingJourneyDates,
  newPlanDateRange,
} from "./idea-plan-dates.ts";
import {
  compareHrefForPlanContext,
  matchingPlanResearchItems,
  parseResearchCategory,
  parseResearchCategoryRouteSegment,
  researchCategoryHref,
  tripSectionHref,
} from "./urls.ts";

const ids = {
  day: "00000000-0000-4000-8000-000000000003",
  item: "00000000-0000-4000-8000-000000000004",
  operation: "00000000-0000-4000-8000-000000000099",
  trip: "00000000-0000-4000-8000-000000000001",
  variant: "00000000-0000-4000-8000-000000000002",
};

test("Ideas field labels have authentic Simplified Chinese translations", () => {
  assert.equal(translateMessage("zh-CN", "Option name"), "备选方案名称");
  assert.equal(translateMessage("zh-CN", "Note (optional)"), "备注（选填）");
  assert.equal(translateMessage("zh-CN", "Pick-up location"), "取车地点");
  assert.equal(translateMessage("zh-CN", "Return location"), "还车地点");
  assert.equal(translateMessage("zh-CN", "Check-in"), "入住");
  assert.equal(translateMessage("zh-CN", "Check-out"), "退房");
  assert.equal(translateMessage("zh-CN", "Stay name"), "住宿名称");
  assert.equal(translateMessage("zh-CN", "Adults"), "成人");
  assert.equal(translateMessage("zh-CN", "Children"), "儿童");
  assert.equal(translateMessage("zh-CN", "Rooms"), "房间");
});

test("booking sites use exact saved details only for durable search links", () => {
  const flight = item({
    category: "flight",
    destination_text: "LAX",
    end_date: "2026-10-12",
    journey_type: "round_trip",
    origin_text: "SFO",
    start_date: "2026-10-04",
  });
  const sites = bookingSitesForItem(flight);
  assert.deepEqual(
    sites.map(({ name }) => name),
    ["Google Flights", "Trip.com", "KAYAK"],
  );
  const google = new URL(sites.find(({ name }) => name === "Google Flights")!.url);
  assert.equal(
    google.searchParams.get("q"),
    "Flights from SFO to LAX on 2026-10-04 returning 2026-10-12",
  );
  assert.equal(
    sites.find(({ name }) => name === "KAYAK")!.url,
    "https://www.kayak.com/flights/SFO-LAX/2026-10-04/2026-10-12",
  );
});

test("booking sites are available before a comparison record exists", () => {
  assert.deepEqual(bookingSitesForCategory("flight"), [
    { name: "Google Flights", url: "https://www.google.com/travel/flights" },
    { name: "Trip.com", opensApp: true, url: "https://www.trip.com/flights/" },
    { name: "KAYAK", opensApp: true, url: "https://www.kayak.com/flights/" },
  ]);
});

test("booking sites do not guess airport codes from city names", () => {
  const sites = bookingSitesForItem(
    item({
      category: "flight",
      destination_text: "Los Angeles",
      origin_text: "San Francisco",
      start_date: "2026-10-04",
    }),
  );
  assert.equal(sites.find(({ name }) => name === "KAYAK")!.url, "https://www.kayak.com/flights/");
  const ctrip = bookingSitesForItem(
    item({
      adult_count: 2,
      category: "flight",
      child_count: 1,
      destination_text: "北京",
      end_date: "2026-10-08",
      origin_text: "上海",
      start_date: "2026-10-04",
    }),
    "cn",
  ).find(({ name }) => name === "携程旅行")!;
  const appUrl = new URL(ctrip.appUrl!);
  const wrappedUrl = new URL(appUrl.searchParams.get("url")!);
  assert.equal(appUrl.protocol, "ctrip:");
  assert.equal(appUrl.pathname, "/h5");
  assert.equal(wrappedUrl.searchParams.get("dcity"), "上海");
  assert.equal(wrappedUrl.searchParams.get("acity"), "北京");
  assert.equal(wrappedUrl.searchParams.get("date"), "2026-10-04");
  assert.equal(wrappedUrl.searchParams.get("rdate"), "2026-10-08");
  assert.equal(wrappedUrl.searchParams.get("adult"), "2");
  assert.equal(wrappedUrl.searchParams.get("children"), "1");
});

test("stay searches pass location and dates to Airbnb and Booking.com", () => {
  const stay = item({
    end_date: "2026-10-08",
    location_text: "Tokyo, Japan",
    start_date: "2026-10-04",
    title: null,
  });
  const sites = bookingSitesForItem(stay);
  assert.deepEqual(
    sites.map(({ name }) => name),
    ["Airbnb", "Trip.com", "Booking.com", "Agoda", "Hilton", "Marriott", "IHG", "Hyatt"],
  );
  const airbnb = new URL(sites.find(({ name }) => name === "Airbnb")!.url);
  const booking = new URL(sites.find(({ name }) => name === "Booking.com")!.url);
  assert.equal(decodeURIComponent(airbnb.pathname), "/s/Tokyo--Japan/homes");
  assert.equal(airbnb.searchParams.get("checkin"), "2026-10-04");
  assert.equal(airbnb.searchParams.get("checkout"), "2026-10-08");
  assert.equal(booking.searchParams.get("ss"), "Tokyo, Japan");
  assert.equal(booking.searchParams.get("checkin"), "2026-10-04");
  assert.equal(booking.searchParams.get("checkout"), "2026-10-08");
  assert.equal(bookingSearchDetails(stay), "Tokyo, Japan · 2026-10-04 → 2026-10-08");
});

test("Booking.com searches the exact hotel name before the surrounding city", () => {
  const stay = item({
    category: "stay",
    title: "Kobe Bay Sheraton Hotel and Towers",
    location_text: "Kobe, Japan",
    source_url: "https://www.booking.com/hotel/jp/kobe-bay-sheraton-hotel-and-towers.html",
  });
  const booking = new URL(
    bookingStayWebUrl("Booking.com", "https://www.booking.com/searchresults.html", stay, "global")!,
  );
  assert.equal(booking.searchParams.get("ss"), "Kobe Bay Sheraton Hotel and Towers");
  assert.equal(
    bookingSitesForItem(stay).some(({ name }) => name === "Booking.com"),
    false,
  );
});

test("saved travel-party counts and dates reach every detailed stay search", () => {
  const stay = item({
    adult_count: 2,
    child_count: 1,
    end_date: "2026-10-08",
    location_text: "Tokyo, Japan",
    room_count: 2,
    start_date: "2026-10-04",
  });
  const sites = bookingSitesForItem(stay);
  for (const site of sites) {
    const url = new URL(site.url);
    assert.match(url.search, /2026-10-04|10%2F04%2F2026|qCiD=04/);
    assert.match(url.toString(), /Tokyo|qDest=Tokyo/);
  }
  const booking = new URL(sites.find(({ name }) => name === "Booking.com")!.url);
  assert.equal(booking.searchParams.get("group_adults"), "2");
  assert.equal(booking.searchParams.get("group_children"), "1");
  assert.equal(booking.searchParams.get("no_rooms"), "2");
  const hilton = new URL(sites.find(({ name }) => name === "Hilton")!.url);
  assert.equal(hilton.searchParams.get("numAdults"), "2");
  assert.equal(hilton.searchParams.get("numChildren"), "1");
  assert.equal(hilton.searchParams.get("numRooms"), "2");
  assert.equal(
    bookingSearchDetails(stay),
    "Tokyo, Japan · 2026-10-04 → 2026-10-08 · 2 adults, 1 child, 2 rooms",
  );
  assert.equal(
    bookingSearchDetails(stay, "zh-CN"),
    "Tokyo, Japan · 2026-10-04 → 2026-10-08 · 2 位成人, 1 名儿童, 2 间房",
  );
});

test("only supported provider search URLs receive trip parameters", () => {
  const flight = bookingSitesForItem(
    item({
      adult_count: 2,
      category: "flight",
      child_count: 1,
      destination_text: "LAX",
      origin_text: "SFO",
      start_date: "2026-10-04",
    }),
  );
  const trip = new URL(flight.find(({ name }) => name === "Trip.com")!.url);
  assert.equal(trip.searchParams.get("dcity"), "SFO");
  assert.equal(trip.searchParams.get("acity"), "LAX");
  assert.equal(trip.searchParams.get("quantity"), "2");
  assert.equal(trip.searchParams.get("childqty"), "1");

  const train = bookingSitesForItem(
    item({
      adult_count: 2,
      category: "train",
      child_count: 1,
      destination_text: "Lyon",
      origin_text: "Paris",
      start_date: "2026-10-04",
    }),
  );
  for (const site of train) {
    assert.match(site.url, /^https:\/\//);
    assert.doesNotMatch(site.url, /\?(?:origin|destination|date)=/);
  }

  const rental = bookingSitesForItem(
    item({
      category: "rental",
      destination_text: "Osaka",
      end_date: "2026-10-08",
      end_time: "15:30",
      origin_text: "Tokyo",
      start_date: "2026-10-04",
      start_time: "09:00",
    }),
  );
  for (const site of rental) assert.equal(new URL(site.url).search, "");
  const enterpriseApp = new URL(rental.find(({ name }) => name === "Enterprise")!.appUrl!);
  assert.equal(enterpriseApp.pathname, "/en/universal-deeplink.html");
});

test("rental and train provider sets open official booking pages without brittle parameters", () => {
  const rental = bookingSitesForCategory("rental");
  const train = bookingSitesForCategory("train");
  assert.deepEqual(
    rental.map(({ name }) => name),
    ["Hertz", "Enterprise", "Avis", "Europcar", "Budget", "SIXT"],
  );
  assert.deepEqual(
    train.map(({ name }) => name),
    ["Amtrak", "Eurail", "SNCF Connect", "SBB", "Omio", "Trip.com"],
  );
});

test("actual Hertz and Trip.com search URL formats retain verified booking details", () => {
  const rental = item({
    category: "rental",
    origin_text: "MXPT51",
    destination_text: "MXPT51",
    start_date: "2026-10-30",
    end_date: "2026-10-31",
    start_time: "12:00",
    end_time: "12:00",
    source_url: "https://www.hertz.com/us/en/book/checkout?pCountryCode=IT",
  });
  const hertz = new URL(
    bookingProviderWebUrl("Hertz", "https://www.hertz.com/us/en", rental, "global"),
  );
  assert.equal(hertz.pathname, "/us/en/book/vehicles");
  assert.equal(hertz.searchParams.get("pid"), "MXPT51");
  assert.equal(hertz.searchParams.get("did"), "MXPT51");
  assert.equal(hertz.searchParams.get("pdate"), "2026-10-30T12:00:00");
  assert.equal(hertz.searchParams.get("ddate"), "2026-10-31T12:00:00");
  assert.equal(hertz.searchParams.get("pCountryCode"), "IT");

  const flight = item({
    category: "flight",
    origin_text: "pek",
    destination_text: "lhr",
    start_date: "2026-11-17",
    end_date: "2026-11-20",
    adult_count: 1,
    source_url:
      "https://hk.trip.com/flights/passenger?dcity=bjs&acity=lon&dairport=pek&aairport=lhr",
  });
  const tripFlight = new URL(
    bookingProviderWebUrl("Trip.com", "https://www.trip.com/flights/", flight, "global"),
  );
  assert.equal(tripFlight.searchParams.get("dcity"), "bjs");
  assert.equal(tripFlight.searchParams.get("acity"), "lon");
  assert.equal(tripFlight.searchParams.get("dairport"), "pek");
  assert.equal(tripFlight.searchParams.get("quantity"), "1");

  const stay = item({
    category: "stay",
    title: "Hotel Musse Ginza Meitetsu",
    location_text: "Tokyo",
    start_date: "2026-10-17",
    end_date: "2026-10-19",
    source_url: "https://hk.trip.com/hotels/detail/?cityEnName=Tokyo&cityId=228&hotelId=12255760",
  });
  const tripStay = new URL(
    bookingStayWebUrl("Trip.com", "https://www.trip.com/hotels/w/home", stay, "global")!,
  );
  assert.equal(tripStay.searchParams.get("city"), "228");
  assert.equal(tripStay.searchParams.get("checkIn"), "2026-10-17");
  assert.equal(tripStay.searchParams.get("checkOut"), "2026-10-19");
  assert.equal(tripStay.searchParams.get("searchValue"), "Hotel Musse Ginza Meitetsu");

  assert.equal(
    bookingSitesForItem(rental).some((site) => site.name === "Hertz"),
    false,
  );
});

test("CN Ideas use category-specific providers without app-store download links", () => {
  assert.deepEqual(
    bookingSitesForCategory("flight", "cn").map(({ name }) => name),
    ["携程旅行", "飞猪旅行", "美团"],
  );
  assert.deepEqual(
    bookingSitesForCategory("stay", "cn").map(({ name }) => name),
    [
      "携程旅行",
      "飞猪旅行",
      "美团",
      "途家民宿",
      "希尔顿官网",
      "万豪官网",
      "洲际酒店集团官网",
      "凯悦官网",
    ],
  );
  assert.deepEqual(
    bookingSitesForCategory("train", "cn").map(({ name }) => name),
    ["携程旅行", "铁路12306"],
  );
  assert.deepEqual(
    bookingSitesForCategory("rental", "cn").map(({ name }) => name),
    ["租租车", "神州租车"],
  );
  for (const category of ["flight", "stay", "train", "rental"] as const) {
    for (const site of bookingSitesForCategory(category, "cn")) {
      assert.match(site.url, /^https:\/\//);
      assert.equal("appStoreUrl" in site, false);
    }
  }
  assert.equal(
    bookingSitesForCategory("flight", "cn").find(({ name }) => name === "美团")?.url,
    "https://i.meituan.com/web",
  );
  assert.equal(
    bookingSitesForCategory("train", "cn").find(({ name }) => name === "铁路12306")?.opensApp,
    true,
  );
  assert.equal(
    bookingSitesForCategory("flight", "cn").find(({ name }) => name === "携程旅行")?.opensApp,
    undefined,
  );
  assert.equal(
    bookingSitesForCategory("flight", "cn").find(({ name }) => name === "携程旅行")?.appUrl,
    "ctrip://wireless/FlightInquire",
  );
  assert.equal(
    bookingSitesForCategory("stay", "cn").find(({ name }) => name === "飞猪旅行")?.appUrl,
    "taobaotravel://h5?url=https%3A%2F%2Fhotel.fliggy.com%2Fhotel_list.htm",
  );
});

test("CN Ctrip deep links carry exact flight, train, and hotel search details", () => {
  const flight = bookingSitesForItem(
    item({
      adult_count: 2,
      category: "flight",
      child_count: 1,
      destination_text: "PEK",
      origin_text: "SHA",
      start_date: "2026-10-01",
    }),
    "cn",
  ).find(({ name }) => name === "携程旅行")!;
  assert.equal(
    flight.appUrl,
    "ctrip://wireless/FlightList?dcity=SHA&acity=PEK&date=2026-10-01&adult=2&children=1",
  );
  const flightWebUrl = new URL(flight.url);
  assert.equal(flightWebUrl.searchParams.get("dcity"), "SHA");
  assert.equal(flightWebUrl.searchParams.get("adult"), "2");

  const train = bookingSitesForItem(
    item({
      adult_count: 2,
      category: "train",
      child_count: 1,
      destination_text: "北京南",
      origin_text: "上海虹桥",
      start_date: "2026-10-01",
    }),
    "cn",
  ).find(({ name }) => name === "携程旅行")!;
  const trainUrl = new URL(train.appUrl!);
  assert.equal(trainUrl.pathname, "/TrainList");
  assert.equal(trainUrl.searchParams.get("departStation"), "上海虹桥");
  assert.equal(trainUrl.searchParams.get("arriveStation"), "北京南");
  assert.equal(trainUrl.searchParams.get("departDate"), "2026-10-01");
  assert.equal(trainUrl.searchParams.get("adult"), "2");
  assert.equal(trainUrl.searchParams.get("children"), "1");

  const stay = bookingSitesForItem(
    item({
      adult_count: 2,
      child_count: 1,
      end_date: "2026-10-03",
      location_text: "杭州",
      room_count: 2,
      start_date: "2026-10-01",
    }),
    "cn",
  ).find(({ name }) => name === "携程旅行")!;
  const nestedHotelUrl = new URL(new URL(stay.appUrl!).searchParams.get("url")!);
  assert.equal(nestedHotelUrl.searchParams.get("cityname"), "杭州");
  assert.equal(nestedHotelUrl.searchParams.get("checkin"), "2026-10-01");
  assert.equal(nestedHotelUrl.searchParams.get("checkout"), "2026-10-03");
  assert.equal(nestedHotelUrl.searchParams.get("adult"), "2");
  assert.equal(nestedHotelUrl.searchParams.get("children"), "1");
  assert.equal(nestedHotelUrl.searchParams.get("crn"), "2");
  assert.equal(stay.url, nestedHotelUrl.toString());
});

test("CN Fliggy app links use the browser-compatible app scheme and encode details once", () => {
  const flight = bookingSitesForItem(
    item({
      adult_count: 2,
      category: "flight",
      child_count: 1,
      destination_text: "北京",
      origin_text: "上海",
      start_date: "2026-10-01",
    }),
    "cn",
  ).find(({ name }) => name === "飞猪旅行")!;
  const flightUrl = new URL(flight.appUrl!);
  assert.equal(flightUrl.protocol, "taobaotravel:");
  assert.equal(flightUrl.hostname, "flight");
  assert.equal(flightUrl.pathname, "/search");
  assert.equal(flightUrl.searchParams.get("depCity"), "上海");
  assert.equal(flightUrl.searchParams.get("arrCity"), "北京");
  assert.equal(flightUrl.searchParams.get("depDate"), "2026-10-01");
  assert.equal(flightUrl.searchParams.get("adtCnt"), "2");
  assert.equal(flightUrl.searchParams.get("childCnt"), "1");
  const flightWebUrl = new URL(flight.url);
  assert.equal(flightWebUrl.searchParams.get("depCity"), "上海");
  assert.equal(flightWebUrl.searchParams.get("adtCnt"), "2");

  const stay = bookingSitesForItem(
    item({
      adult_count: 2,
      child_count: 1,
      end_date: "2026-10-03",
      location_text: "杭州",
      room_count: 2,
      start_date: "2026-10-01",
    }),
    "cn",
  ).find(({ name }) => name === "飞猪旅行")!;
  const stayUrl = new URL(stay.appUrl!);
  assert.equal(stayUrl.protocol, "taobaotravel:");
  assert.equal(stayUrl.hostname, "h5");
  const nestedStayUrl = new URL(stayUrl.searchParams.get("url")!);
  assert.equal(nestedStayUrl.searchParams.get("checkIn"), "2026-10-01");
  assert.equal(nestedStayUrl.searchParams.get("checkOut"), "2026-10-03");
  assert.equal(nestedStayUrl.searchParams.get("city"), "杭州");
  assert.equal(nestedStayUrl.searchParams.get("adultNum"), "2");
  assert.equal(nestedStayUrl.searchParams.get("childNum"), "1");
  assert.equal(nestedStayUrl.searchParams.get("roomNum"), "2");
});

test("app launching is limited to mobile and tablet devices, not narrow desktop windows", () => {
  assert.equal(
    isBookingAppDevice({
      maxTouchPoints: 0,
      platform: "Linux x86_64",
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140 Safari/537.36",
      viewportMatches: true,
    }),
    false,
  );
  assert.equal(
    isBookingAppDevice({
      maxTouchPoints: 5,
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh) Version/18.0 Mobile Safari/605.1.15",
      viewportMatches: true,
    }),
    true,
  );
  assert.equal(
    isBookingAppDevice({
      maxTouchPoints: 5,
      platform: "Linux armv8l",
      userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel Tablet) Chrome/140 Safari/537.36",
      viewportMatches: true,
    }),
    true,
  );
});

test("custom scheme launches retain a short website fallback window", () => {
  assert.equal(customSchemeFallbackDelay(), 1_200);
});

test("booking site dialog has one app-or-web action and no download-app control", async () => {
  const [dialog, opener] = await Promise.all([
    readFile(new URL("./components/booking-sites-dialog.tsx", import.meta.url), "utf8"),
    readFile(new URL("./components/open-app-deep-link.ts", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(dialog, /appStoreUrl|Get the \{site\} app|Download/);
  assert.match(dialog, /openAppDeepLink/);
  assert.match(dialog, /href=\{site\.url\}/);
  assert.match(dialog, /target="_blank"/);
  assert.match(opener, /max-width: 1199px/);
  assert.match(opener, /window\.location\.assign\(appUrl\)/);
  assert.match(opener, /window\.location\.assign\(webUrl\)/);
  assert.match(opener, /visibilitychange/);
  assert.doesNotMatch(opener, /about:blank/);
});

test("connecting flight edits keep the journey endpoints instead of promoting a stopover", () => {
  const form = new FormData();
  form.set("title", "Connecting flight");
  form.set("journeyType", "round_trip");
  form.set("originText", "PVG");
  form.set("destinationText", "LHR");
  form.set(
    "segments",
    JSON.stringify([
      { departureDate: "2026-11-20", destination: "HND", origin: "PVG" },
      { departureDate: "2026-11-20", destination: "LHR", origin: "HND" },
      { departureDate: "2026-11-25", destination: "HND", origin: "LHR" },
      { departureDate: "2026-11-25", destination: "PVG", origin: "HND" },
    ]),
  );
  const values = researchItemInputFromForm({
    category: "flight",
    form,
    tripId: "00000000-0000-4000-8000-000000000001",
  });
  assert.equal(values.originText, "PVG");
  assert.equal(values.destinationText, "LHR");
  assert.equal(values.segments.length, 4);
});

test("flight Ideas retain a chosen airport for every leg that uses its code", () => {
  const sha = {
    coordinateSystem: "wgs84",
    displayName: "Shanghai Hongqiao Airport",
    latitude: 31.19,
    longitude: 121.33,
    provider: "google",
    providerPlaceId: "sha-google",
  };
  const syd = {
    coordinateSystem: "wgs84",
    displayName: "Sydney Airport",
    latitude: -33.94,
    longitude: 151.18,
    provider: "google",
    providerPlaceId: "syd-google",
  };
  const form = new FormData();
  form.set(
    "segments",
    JSON.stringify([
      {
        origin: "SHA",
        destination: "SYD",
        departureDate: "2026-12-25",
        originPlace: sha,
        destinationPlace: syd,
      },
      {
        origin: "SYD",
        destination: "SHA",
        departureDate: "2027-01-02",
        originPlace: syd,
        destinationPlace: sha,
      },
    ]),
  );
  const input = researchItemInputFromForm({ category: "flight", form, tripId: ids.trip });
  const parsed = createResearchItemSchema.safeParse({ ...input, operationId: ids.operation });
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal(parsed.data.segments[0].originPlace?.providerPlaceId, "sha-google");
    assert.equal(parsed.data.segments[1].destinationPlace?.providerPlaceId, "sha-google");
  }
  assert.equal(airportPlaceQuery("pvg"), "PVG airport");
  assert.equal(airportPlaceQuery("Shanghai Hongqiao Airport"), "Shanghai Hongqiao Airport");
});

test("flight ideas save without an option name, airline, or flight number", () => {
  const route = new FormData();
  route.set("originText", "SHA");
  route.set("destinationText", "SYD");
  route.set(
    "segments",
    JSON.stringify([{ departureDate: "2026-12-25", destination: "SYD", origin: "SHA" }]),
  );
  assert.equal(researchDraftCanSave(route, "flight"), true);
  const routeInput = researchItemInputFromForm({
    category: "flight",
    form: route,
    tripId: ids.trip,
  });
  assert.equal(routeInput.title, "SHA → SYD Dec 25 2026");
  assert.equal(routeInput.segments[0].carrier, null);
  assert.equal(routeInput.segments[0].serviceNumber, null);
  assert.equal(
    createResearchItemSchema.safeParse({ ...routeInput, operationId: ids.operation }).success,
    true,
  );

  const price = new FormData();
  price.set("totalPriceAmount", "2681");
  price.set("currency", "CNY");
  assert.equal(researchDraftCanSave(price, "flight"), true);
  const priceInput = researchItemInputFromForm({
    category: "flight",
    form: price,
    tripId: ids.trip,
  });
  assert.equal(priceInput.title, "Flight · CNY 2681");
  assert.equal(
    createResearchItemSchema.safeParse({ ...priceInput, operationId: ids.operation }).success,
    true,
  );

  const date = new FormData();
  date.set("segments", JSON.stringify([{ departureDate: "2026-12-25" }]));
  assert.equal(researchDraftCanSave(date, "flight"), true);
  assert.equal(
    researchItemInputFromForm({ category: "flight", form: date, tripId: ids.trip }).title,
    "Flight · 2026-12-25",
  );
  assert.equal(researchDraftCanSave(new FormData(), "flight"), false);
});

test("a flight arrival one year late is rejected before saving", () => {
  const base = {
    category: "flight",
    operationId: ids.operation,
    title: "SHA to AKL",
    tripId: ids.trip,
  };
  const segment = {
    origin: "SHA",
    destination: "AKL",
    departureDate: "2026-12-26",
    arrivalDate: "2027-12-26",
  };
  const invalid = createResearchItemSchema.safeParse({ ...base, segments: [segment] });
  assert.equal(invalid.success, false);
  if (!invalid.success) assert.match(invalid.error.issues[0].message, /Check the year/);
  assert.equal(
    createResearchItemSchema.safeParse({
      ...base,
      segments: [{ ...segment, arrivalDate: "2026-12-26" }],
    }).success,
    true,
  );
  assert.equal(
    createResearchItemSchema.safeParse({
      ...base,
      segments: [{ ...segment, departureDate: "2026-12-31", arrivalDate: "2027-01-01" }],
    }).success,
    true,
  );
});

test("each selected Plan needs its own flight anchor or activity day", () => {
  const first = plan();
  const second = { ...plan(), variantId: "second" };
  const flight = item({ category: "flight", start_date: "2026-12-25" });
  const activity = item({ category: "activity", start_date: null });
  const empty = emptyIdeaVariantPlacement();
  assert.equal(placementReady(flight, first, empty), false);
  assert.equal(placementReady(flight, second, { ...empty, anchorDayNumber: 1 }), true);
  assert.equal(placementReady(activity, first, empty), false);
  assert.equal(placementReady(activity, second, { ...empty, dayId: "day-2" }), true);
});

test("dated non-flight ideas prefill their matching day separately for each Plan", () => {
  const first = plan();
  const second = { ...plan(), days: first.days.map((day) => ({ ...day, id: `second-${day.id}` })) };
  for (const category of ["stay", "rental", "activity", "train"] as const) {
    const idea = item({ category, start_date: first.days[1].date });
    const placement = initialIdeaVariantPlacement(idea, first);
    assert.equal(placement.dayId, first.days[1].id);
    assert.equal(initialIdeaVariantPlacement(idea, second).dayId, second.days[1].id);
    assert.equal(placementReady(idea, first, placement), true);
  }
  assert.deepEqual(
    initialIdeaVariantPlacement(item({ category: "flight" }), first),
    emptyIdeaVariantPlacement(),
  );
  assert.deepEqual(
    initialIdeaVariantPlacement(item({ category: "stay", start_date: "2030-01-01" }), first),
    emptyIdeaVariantPlacement(),
  );
  assert.deepEqual(
    initialIdeaVariantPlacement(item({ category: "activity", start_date: null }), first),
    emptyIdeaVariantPlacement(),
  );
});

test("idea placement excludes transport, hotels, flight stops and timed activities from manual order", () => {
  const day = plan().days[0];
  day.items = [
    "activity",
    "meal",
    "transport",
    "car_rental",
    "hotel",
    "flight",
    "train",
    "location",
  ].map((type) => ({
    ...plan().days[0].items[0],
    id: type,
    type: type as ResearchPlanItem["type"],
  }));
  day.items.push({
    ...day.items[0],
    id: "flight-stop",
    type: "activity",
    details: { flightEndpointParentId: "flight" },
  });
  assert.deepEqual(
    ideaOrderCandidates(item({ category: "activity", start_time: null }), day).map(({ id }) => id),
    ["activity", "meal"],
  );
  for (const category of ["stay", "flight", "train", "rental"] as const)
    assert.deepEqual(ideaOrderCandidates(item({ category }), day), []);
  assert.deepEqual(
    ideaOrderCandidates(item({ category: "activity", start_time: "10:00" }), day),
    [],
  );
});

test("Ideas apply preserves source dates in the Plan item and prefers a matching Plan day", async () => {
  const migration = await readFile(
    new URL(
      "../../../database/shared/migrations/20260922160000_idea_plan_dates.sql",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(migration, /day\.date = source\.start_date/);
  assert.match(migration, /'ideaStartDate', source\.start_date/);
  assert.match(
    migration,
    /'departureDate', CASE WHEN source\.category IN \('flight', 'train'\) THEN source\.start_date END/,
  );
  assert.match(
    migration,
    /'arrivalDate', CASE WHEN source\.category IN \('flight', 'train'\) THEN source\.end_date END/,
  );
});

function item(overrides: Partial<ResearchItem> = {}): ResearchItem {
  return {
    adult_count: null,
    category: "stay",
    child_count: null,
    created_at: "2026-08-09T12:00:00.000Z",
    currency: null,
    day_id: null,
    destination_place_id: null,
    destination_text: null,
    end_date: null,
    end_time: null,
    id: "00000000-0000-4000-8000-000000000010",
    itinerary_item_id: null,
    journey_type: null,
    links: [],
    location_place_id: null,
    location_text: null,
    note: null,
    observed_at: "2026-08-09T12:00:00.000Z",
    origin_text: null,
    origin_place_id: null,
    room_count: null,
    segments: [],
    source_url: null,
    raw_share_text: null,
    start_date: null,
    start_time: null,
    title: "Hilton Tokyo",
    total_price_amount: null,
    trip_id: ids.trip,
    updated_at: "2026-08-09T12:00:00.000Z",
    version: 1,
    ...overrides,
  };
}

function plan(): ResearchPlanSnapshot {
  return {
    days: [
      {
        date: "2026-09-03",
        dayNumber: 1,
        id: ids.day,
        items: [
          {
            details: { mode: "flight" },
            id: ids.item,
            place_id: null,
            price_amount: null,
            price_currency: null,
            title: "United UA837",
            type: "transport",
          },
        ],
      },
      { date: "2026-09-04", dayNumber: 2, id: "day-2", items: [] },
      { date: "2026-09-05", dayNumber: 3, id: "day-3", items: [] },
      { date: "2026-09-12", dayNumber: 4, id: "day-4", items: [] },
    ],
    variantId: ids.variant,
    variantName: "Plan A",
  };
}

test("each dated flight journey must have its own Plan day", () => {
  const flight = item({
    category: "flight",
    journey_type: "round_trip",
    start_date: "2026-09-03",
    end_date: "2026-09-12",
    segments: [
      { origin: "PVG", destination: "IST", departureDate: "2026-09-03", journeyIndex: 0 },
      { origin: "IST", destination: "MXP", departureDate: "2026-09-04", journeyIndex: 0 },
      { origin: "MXP", destination: "PVG", departureDate: "2026-09-12", journeyIndex: 1 },
    ],
  });
  assert.deepEqual(missingJourneyDates(flight, { ...plan(), days: plan().days.slice(0, 1) }), [
    "2026-09-04",
    "2026-09-12",
  ]);
});

test("a new Plan anchors the outbound flight to the chosen Day and preserves its duration", () => {
  assert.deepEqual(newPlanDateRange("2026-11-20", 3, 5, ["2026-11-20", "2026-11-25"]), {
    start: "2026-11-18",
    end: "2026-11-25",
  });
  assert.deepEqual(newPlanDateRange("2026-11-20", 1, 5, ["2026-11-20"]), {
    start: "2026-11-20",
    end: "2026-11-24",
  });
});

test("current Plan preview anchors a chosen Day before adding later flight days", () => {
  const dated = {
    ...plan(),
    days: [
      { ...plan().days[0], date: "2026-09-05", dayNumber: 1 },
      { ...plan().days[0], id: "day-2", date: "2026-09-06", dayNumber: 2 },
    ],
  };
  assert.deepEqual(anchoredPlanDateChange(["2026-11-20", "2026-11-25"], dated, 2), {
    before: ["2026-09-05", "2026-09-06"],
    after: ["2026-11-19", "2026-11-25"],
  });
});

test("ResearchItem saves with category and only a title or only a URL", () => {
  assert.equal(
    createResearchItemSchema.parse({
      category: "stay",
      operationId: ids.operation,
      title: "Hilton Tokyo",
      tripId: ids.trip,
    }).title,
    "Hilton Tokyo",
  );
  assert.equal(
    createResearchItemSchema.parse({
      category: "flight",
      operationId: ids.operation,
      sourceUrl: "https://example.com/fare",
      tripId: ids.trip,
    }).sourceUrl,
    "https://example.com/fare",
  );
  assert.deepEqual(
    createResearchItemSchema.parse({
      category: "flight",
      operationId: ids.operation,
      title: "ANA idea",
      tripId: ids.trip,
    }).segments,
    [],
  );
});

test("saved rental times with PostgreSQL seconds remain editable at minute precision", () => {
  const parsed = createResearchItemSchema.parse({
    category: "rental",
    endDate: "2026-09-30",
    endTime: "10:00:00",
    operationId: ids.operation,
    startDate: "2026-09-26",
    startTime: "10:00:00",
    title: "SIXT",
    tripId: ids.trip,
  });
  assert.equal(parsed.startTime, "10:00");
  assert.equal(parsed.endTime, "10:00");
});

test("Ideas persist only valid category-specific traveler and room counts", async () => {
  const parsed = createResearchItemSchema.parse({
    adultCount: 2,
    category: "stay",
    childCount: 1,
    operationId: ids.operation,
    roomCount: 2,
    title: "Tokyo stay",
    tripId: ids.trip,
  });
  assert.equal(parsed.adultCount, 2);
  assert.equal(parsed.childCount, 1);
  assert.equal(parsed.roomCount, 2);
  assert.throws(() =>
    createResearchItemSchema.parse({
      adultCount: 2,
      category: "rental",
      operationId: ids.operation,
      title: "Car",
      tripId: ids.trip,
    }),
  );
  assert.throws(() =>
    createResearchItemSchema.parse({
      category: "flight",
      operationId: ids.operation,
      roomCount: 2,
      title: "Flight",
      tripId: ids.trip,
    }),
  );
  const [migration, fields, values] = await Promise.all([
    readFile(
      new URL(
        "../../../supabase/migrations/20260905030000_research_travel_party.sql",
        import.meta.url,
      ),
      "utf8",
    ),
    readFile(new URL("./components/research-item-common-fields.tsx", import.meta.url), "utf8"),
    readFile(new URL("./research-item-form-values.ts", import.meta.url), "utf8"),
  ]);
  assert.match(migration, /adult_count smallint/);
  assert.match(migration, /child_count smallint/);
  assert.match(migration, /room_count smallint/);
  assert.match(fields, /name: "adultCount"/);
  assert.match(fields, /name: "childCount"/);
  assert.match(fields, /name: "roomCount"/);
  assert.match(values, /adultCount: optionalInteger/);
  assert.match(values, /childCount: optionalInteger/);
  assert.match(values, /roomCount: category === "stay"/);
});

test("all research editors use two pages with price first on the primary step", () => {
  assert.deepEqual(
    researchItemFormSteps("flight").map(({ id, title }) => [id, title]),
    [
      ["primary", "Flight"],
      ["details", "Details"],
    ],
  );
  assert.deepEqual(
    researchItemFormSteps("stay").map(({ id, title }) => [id, title]),
    [
      ["primary", "Hotel"],
      ["details", "Details"],
    ],
  );
  assert.equal(researchItemFormSteps("stay")[0].title, "Hotel");
  assert.equal(researchItemFormSteps("rental")[0].title, "Rental car");
  assert.equal(researchItemFormSteps("train").length, 2);
  assert.equal(researchItemFormSteps("rental").length, 2);
  assert.equal(researchItemPriceStep("flight"), "primary");
  assert.equal(researchItemPriceStep("train"), "primary");
  assert.equal(researchItemPriceStep("rental"), "primary");
  assert.equal(researchItemPriceStep("stay"), "primary");
});

test("route-only journey drafts normalize blank dates before ISO validation", () => {
  assert.equal(firstPresentIsoDate("", undefined, null), null);
  assert.equal(firstPresentIsoDate("", "2026-10-04"), "2026-10-04");
});

test("each journey segment keeps its own carrier", () => {
  const parsed = createResearchItemSchema.parse({
    category: "flight",
    operationId: ids.operation,
    segments: [
      { carrier: "ANA", departureDate: "2026-10-04", destination: "NRT", origin: "SFO" },
      { carrier: "United", departureDate: "2026-10-12", destination: "SFO", origin: "NRT" },
    ],
    title: "Round trip",
    tripId: ids.trip,
  });
  assert.deepEqual(
    parsed.segments.map(({ carrier }) => carrier),
    ["ANA", "United"],
  );
});

test("price is optional and partial ResearchItems derive as Ideas", () => {
  const parsed = createResearchItemSchema.parse({
    category: "stay",
    note: "Check the member rate",
    operationId: ids.operation,
    tripId: ids.trip,
  });
  assert.equal(parsed.totalPriceAmount, undefined);
  assert.equal(isReadyToCompare(item()), false);
  assert.deepEqual(missingComparisonFields(item()), ["price", "location", "dates"]);
});

test("updating the same item makes it ready without changing its identity", () => {
  const partial = item();
  const updated = {
    ...partial,
    currency: "USD",
    end_date: "2026-10-08",
    location_text: "Tokyo",
    start_date: "2026-10-04",
    total_price_amount: 642,
  };
  assert.equal(updated.id, partial.id);
  assert.equal(isReadyToCompare(updated), true);
});

test("Flight readiness requires price, currency, route, and depart date", () => {
  assert.equal(
    isReadyToCompare(
      item({
        category: "flight",
        currency: "USD",
        destination_text: "Tokyo",
        origin_text: "SFO",
        start_date: "2026-10-04",
        total_price_amount: 620,
      }),
    ),
    true,
  );
});

test("journey-based Flight readiness requires every expected segment", () => {
  const flight = item({
    category: "flight",
    currency: "USD",
    destination_text: "NRT",
    end_date: "2026-10-12",
    journey_type: "round_trip",
    origin_text: "SFO",
    start_date: "2026-10-04",
    total_price_amount: 620,
  });
  assert.equal(
    isReadyToCompare({
      ...flight,
      segments: [{ departureDate: "2026-10-04", destination: "NRT", origin: "SFO" }],
    }),
    false,
  );
  assert.match(
    missingComparisonFields({
      ...flight,
      segments: [{ departureDate: "2026-10-04", destination: "NRT", origin: "SFO" }],
    }).join(","),
    /flight segments/,
  );
  assert.equal(
    isReadyToCompare({
      ...flight,
      segments: [
        { departureDate: "2026-10-04", destination: "NRT", origin: "SFO" },
        { departureDate: "2026-10-12", destination: "SFO", origin: "NRT" },
      ],
    }),
    true,
  );
});

test("Stay readiness and per-night price are derived", () => {
  const stay = item({
    currency: "USD",
    end_date: "2026-10-08",
    location_text: "Tokyo",
    start_date: "2026-10-04",
    total_price_amount: 642,
  });
  assert.equal(isReadyToCompare(stay), true);
  assert.equal(stayNightCount(stay), 4);
  assert.equal(stayPerNightPrice(stay), 160.5);
  assert.equal(researchContextLabel(stay), "Tokyo · Oct 4–Oct 8");
});

test("Rental same-place return is inferred from persisted place identity", () => {
  assert.equal(
    rentalReturnsToPickup(
      item({
        category: "rental",
        destination_place_id: "00000000-0000-4000-8000-000000000020",
        destination_text: "SFO",
        origin_place_id: "00000000-0000-4000-8000-000000000020",
        origin_text: "SFO",
      }),
    ),
    true,
  );
  assert.equal(
    rentalReturnsToPickup(
      item({ category: "rental", destination_text: "LAX", origin_text: "SFO" }),
    ),
    false,
  );
});

test("zero is a real comparison-ready price and Stay checkout defaults to the next day", () => {
  assert.equal(
    isReadyToCompare(
      item({
        currency: "USD",
        end_date: "2026-10-05",
        location_text: "Tokyo",
        start_date: "2026-10-04",
        total_price_amount: 0,
      }),
    ),
    true,
  );
  assert.equal(addIsoDateDays("2026-10-04", 1), "2026-10-05");
});

test("Train and Rental readiness use their minimal category context", () => {
  const common = { currency: "JPY", start_date: "2026-10-04", total_price_amount: 8000 };
  assert.equal(
    isReadyToCompare(
      item({ ...common, category: "train", destination_text: "Kyoto", origin_text: "Tokyo" }),
    ),
    true,
  );
  assert.equal(
    isReadyToCompare(
      item({ ...common, category: "rental", end_date: "2026-10-08", origin_text: "Tokyo" }),
    ),
    true,
  );
});

test("Known Cost sums canonical Plan prices and keeps currencies separate", () => {
  const values = knownCostFromBreakdown(
    planCostBreakdown(
      [
        ["flight", 842.25, "USD"],
        ["stay", 610, "USD"],
        ["train", 76000, "JPY"],
        ["unpriced", null, null],
      ].map(([id, price_amount, price_currency], index) => ({
        dayNumber: index + 1,
        id: String(id),
        price_amount: price_amount as number | null,
        price_currency: price_currency as string | null,
        title: String(id),
        type: "transport" as const,
      })),
    ),
  );
  assert.deepEqual(values, [
    { amount: 76000, currency: "JPY" },
    { amount: 1452.25, currency: "USD" },
  ]);
});

test("Known Cost breakdown exposes every canonical priced Plan item exactly once", () => {
  const lines = planCostBreakdown([
    {
      dayNumber: 1,
      id: "flight",
      price_amount: 842.15,
      price_currency: "USD",
      title: "ANA",
      type: "transport",
    },
    {
      dayNumber: 2,
      id: "activity",
      price_amount: 25,
      price_currency: "USD",
      title: "Museum",
      type: "activity",
    },
    {
      dayNumber: 3,
      id: "unpriced",
      price_amount: null,
      price_currency: null,
      title: "Walk",
      type: "activity",
    },
  ]);
  assert.deepEqual(
    lines.map(({ itemId }) => itemId),
    ["flight", "activity"],
  );
  assert.deepEqual(knownCostFromBreakdown(lines), [{ amount: 867.15, currency: "USD" }]);
});

test("Plan Cost converts every canonical line to the Trip currency with one dated rate table", () => {
  const rates = parseEcbReferenceRates(`
    <Cube><Cube time="2026-08-11">
      <Cube currency="USD" rate="2.0"/>
      <Cube currency="JPY" rate="200.0"/>
    </Cube></Cube>
  `);
  assert.ok(rates);
  const lines = convertPlanCostBreakdown(
    planCostBreakdown([
      {
        dayNumber: 1,
        id: "usd",
        price_amount: 5,
        price_currency: "USD",
        title: "Flight",
        type: "transport",
      },
      {
        dayNumber: 2,
        id: "jpy",
        price_amount: 1000,
        price_currency: "JPY",
        title: "Stay",
        type: "hotel",
      },
    ]),
    "USD",
    rates,
  );
  assert.deepEqual(
    lines.map(({ convertedAmount, itemId }) => ({ convertedAmount, itemId })),
    [
      { convertedAmount: 10, itemId: "jpy" },
      { convertedAmount: 5, itemId: "usd" },
    ],
  );
  assert.deepEqual(planCostSummary(lines, "USD", rates), {
    amount: 15,
    complete: true,
    converted: true,
    currency: "USD",
    itemCount: 2,
    rateDate: "2026-08-11",
    unavailableCurrencies: [],
  });
});

test("price sorting partitions currencies and sorts numerically only within one currency", () => {
  const rows = [
    item({
      currency: "JPY",
      id: "jpy-low",
      location_text: "Tokyo",
      start_date: "2026-10-04",
      end_date: "2026-10-05",
      total_price_amount: 5000,
    }),
    item({
      currency: "USD",
      id: "usd-high",
      location_text: "Tokyo",
      start_date: "2026-10-04",
      end_date: "2026-10-05",
      total_price_amount: 900,
    }),
    item({
      currency: "USD",
      id: "usd-low",
      location_text: "Tokyo",
      start_date: "2026-10-04",
      end_date: "2026-10-05",
      total_price_amount: 610,
    }),
    item({ id: "idea" }),
  ];
  assert.deepEqual(
    sortResearchItems(rows, "price", "USD").map(({ id }) => id),
    ["usd-low", "usd-high", "jpy-low", "idea"],
  );
});

test("legacy round trips infer same-day arrival for each reverse leg", () => {
  assert.deepEqual(
    initialResearchSegments({
      destination: "Tokyo",
      endDate: "2026-09-12",
      origin: "San Francisco",
      startDate: "2026-09-03",
    }).map(({ arrivalDate, departureDate, destination, origin }) => ({
      arrivalDate,
      departureDate,
      destination,
      origin,
    })),
    [
      {
        arrivalDate: "2026-09-03",
        departureDate: "2026-09-03",
        destination: "Tokyo",
        origin: "San Francisco",
      },
      {
        arrivalDate: "2026-09-12",
        departureDate: "2026-09-12",
        destination: "San Francisco",
        origin: "Tokyo",
      },
    ],
  );
});

test("flight date defaults cover every connecting segment and preserve explicit arrivals", () => {
  const segments = [
    { origin: "SHA", destination: "HAK", departureDate: "2026-12-25" },
    { origin: "HAK", destination: "SYD", departureDate: "2026-12-26", arrivalDate: null },
    { origin: "SYD", destination: "HAK", departureDate: "2027-01-02", arrivalDate: "" },
    {
      origin: "HAK",
      destination: "SHA",
      departureDate: "2027-01-03",
      arrivalDate: "2027-01-04",
      departureTime: "23:00",
      arrivalTime: "01:00",
    },
  ];
  const expected = ["2026-12-25", "2026-12-26", "2027-01-02", "2027-01-04"];
  assert.deepEqual(
    segments.map(defaultFlightArrivalDate).map(({ arrivalDate }) => arrivalDate),
    expected,
  );
  assert.deepEqual(
    initialResearchSegments({ category: "flight", segments }).map(({ arrivalDate }) => arrivalDate),
    expected,
  );
  assert.deepEqual(initialResearchSegments({ category: "train", segments }), segments);
  assert.equal(segments[0].arrivalDate, undefined);
});

test("manual flight departure dates fill and follow same-day defaults without changing explicit arrivals", () => {
  const blank = { origin: "SFO", destination: "HND", departureDate: "", arrivalDate: "" };
  const first = changeSegmentDepartureDate(blank, "2026-09-03", true);
  assert.equal(first.arrivalDate, "2026-09-03");
  assert.equal(changeSegmentDepartureDate(first, "2026-09-04", true).arrivalDate, "2026-09-04");
  assert.equal(changeSegmentDepartureDate(first, "", true).arrivalDate, "");
  assert.equal(
    changeSegmentDepartureDate({ ...first, arrivalDate: "2026-09-05" }, "2026-09-04", true)
      .arrivalDate,
    "2026-09-05",
  );
  assert.equal(
    changeSegmentDepartureDate({ ...first, arrivalTime: "18:00" }, "2026-09-04", true).arrivalDate,
    "2026-09-03",
  );
  assert.equal(changeSegmentDepartureDate(blank, "2026-09-03", false).arrivalDate, "");
});

test("decision slots prefer canonical item, then Day context, then normalized comparison context", () => {
  assert.equal(researchDecisionSlotKey(item({ itinerary_item_id: ids.item })), `item:${ids.item}`);
  assert.equal(researchDecisionSlotKey(item({ day_id: ids.day })), `day:${ids.day}:stay`);
  assert.equal(
    researchDecisionSlotKey(
      item({
        category: "flight",
        destination_text: " Tokyo ",
        origin_text: "SFO",
        start_date: "2026-09-03",
      }),
    ),
    "context:flight:sfo:tokyo:-:2026-09-03:-",
  );
});

test("OptionImpact names exact, shifted, longer, and shorter Plan outcomes", () => {
  const flight = item({
    category: "flight",
    currency: "USD",
    destination_text: "NRT",
    end_date: "2026-09-12",
    itinerary_item_id: ids.item,
    origin_text: "SFO",
    start_date: "2026-09-03",
    total_price_amount: 842,
  });
  assert.equal(deriveOptionImpact(flight, plan()).code, "exact_fit");
  assert.equal(
    deriveOptionImpact({ ...flight, itinerary_item_id: null }, plan()).currentTitle,
    undefined,
  );
  assert.equal(
    deriveOptionImpact({ ...flight, start_date: "2026-09-05", end_date: "2026-09-14" }, plan())
      .code,
    "date_shift_same_duration",
  );
  const longer = deriveOptionImpact({ ...flight, end_date: "2026-09-15" }, plan());
  assert.equal(longer.code, "structural_change");
  assert.equal(longer.planAction, "extend_plan");
  assert.equal(longer.dayDelta, 3);
  const shorter = deriveOptionImpact({ ...flight, end_date: "2026-09-10" }, plan());
  assert.equal(shorter.planAction, "remove_days_first");
  assert.equal(shorter.dayDelta, -2);
  assert.equal(
    deriveOptionImpact({ ...flight, itinerary_item_id: "missing" }, plan()).code,
    "manual_review",
  );
});

test("OptionImpact makes a Rental pickup/return pair applicable on matching Plan Days", () => {
  const rental = item({
    category: "rental",
    currency: "USD",
    destination_text: "NRT",
    end_date: "2026-09-12",
    origin_text: "Tokyo",
    start_date: "2026-09-03",
    total_price_amount: 340,
  });
  const impact = deriveOptionImpact(rental, plan());
  assert.equal(impact.planAction, "apply");
  assert.equal(impact.affectedDayCount, 2);
});

test("Trip navigation uses Plan and one Research route", () => {
  assert.equal(
    tripSectionHref(ids.trip, "plan", ids.variant),
    `/trips/${ids.trip}?variant=${ids.variant}`,
  );
  assert.equal(
    tripSectionHref(ids.trip, "compare", ids.variant),
    `/trips/${ids.trip}/compare/flights?variant=${ids.variant}`,
  );
  assert.equal(
    researchCategoryHref(ids.trip, "rental", { variantId: ids.variant }),
    `/trips/${ids.trip}/compare/rentals?variant=${ids.variant}`,
  );
});

test("Plan comparison URLs carry stable category, day, item, and variant context", () => {
  const context = {
    category: "stay" as const,
    dayId: ids.day,
    itemId: ids.item,
    variantId: ids.variant,
  };
  const href = compareHrefForPlanContext(ids.trip, context);
  const url = new URL(href, "https://trip-planner.invalid");
  assert.equal(url.pathname, `/trips/${ids.trip}/compare/stays`);
  assert.equal(url.searchParams.get("category"), null);
  assert.equal(url.searchParams.get("dayId"), ids.day);
  assert.equal(url.searchParams.get("itemId"), ids.item);
  assert.equal(url.searchParams.get("variant"), ids.variant);
});

test("category query parsing includes Activities alongside the price categories", () => {
  assert.equal(parseResearchCategory("flight"), "flight");
  assert.equal(parseResearchCategory("activity"), "activity");
  assert.equal(parseResearchCategoryRouteSegment("trains"), "train");
  assert.equal(parseResearchCategoryRouteSegment("activities"), "activity");
});

test("contextual comparisons include exact and same-Day alternatives", () => {
  const rows = [
    item({ category: "stay", day_id: ids.day, itinerary_item_id: ids.item }),
    item({ day_id: ids.day, id: "00000000-0000-4000-8000-000000000011" }),
  ];
  assert.equal(
    matchingPlanResearchItems(rows, {
      category: "stay",
      dayId: ids.day,
      itemId: ids.item,
      variantId: ids.variant,
    }).length,
    2,
  );
});

test("Plan context maps only relevant price-comparison categories", () => {
  assert.equal(plannerResearchCategory({ id: "hotel" } as never), "stay");
  assert.equal(plannerResearchCategory({ id: "car_rental" } as never), "rental");
  assert.equal(
    plannerResearchCategory(
      { id: "transport" } as never,
      {
        details: { mode: "flight" },
        type: "transport",
      } as never,
    ),
    "flight",
  );
  assert.equal(plannerResearchCategory({ id: "activities" } as never), undefined);
});

test("Ideas keeps stable category URLs while showing a unified saved list", async () => {
  const [legacyPage, categoryPage, route, workspace] = await Promise.all(
    [
      "../../app/trips/[tripId]/compare/page.tsx",
      "../../app/trips/[tripId]/compare/[category]/page.tsx",
      "./compare-route.tsx",
      "./components/compare-workspace.tsx",
    ].map((path) => readFile(new URL(path, import.meta.url), "utf8")),
  );
  const nav = await readFile(
    new URL("../trips/components/trip-app-bar.tsx", import.meta.url),
    "utf8",
  );
  assert.match(legacyPage, /redirect\(/);
  assert.match(categoryPage, /parseResearchCategoryRouteSegment/);
  assert.match(categoryPage, /ResearchCompareRoute/);
  assert.match(route, /getResearchPlanSnapshot/);
  assert.match(workspace, /: items;/);
  assert.doesNotMatch(workspace, /<CategorySelector|categoryHrefs/);
  assert.doesNotMatch(workspace, /window\.history\.pushState\(null/);
  assert.match(nav, /label: "Ideas"/);
  assert.match(nav, /next\/link/);
  assert.match(nav, /window\.location\.assign/);
  assert.match(nav, /documentNavigation/);
  assert.doesNotMatch(
    `${legacyPage}\n${categoryPage}\n${nav}`,
    /activeTab|setActiveTab|\/ideas|\/options/,
  );
});

test("Trip detail keeps Ideas capture inline and uses one mobile destination tab bar", async () => {
  const [
    planPage,
    comparePage,
    appBar,
    appBarOverlays,
    barMenu,
    menuAccountActions,
    planToolbar,
    contextBar,
    compareWorkspace,
    routeState,
  ] = await Promise.all(
    [
      "../../app/trips/[tripId]/page.tsx",
      "../../app/trips/[tripId]/compare/page.tsx",
      "../trips/components/trip-app-bar.tsx",
      "../trips/components/trip-app-bar-overlays.tsx",
      "../trips/components/trip-app-bar-menu.tsx",
      "../trips/components/trip-menu-account-actions.tsx",
      "../itinerary/components/planner-toolbar.tsx",
      "../itinerary/components/planner-context-bar.tsx",
      "./components/compare-workspace.tsx",
      "./components/trip-detail-route-state.tsx",
    ].map((path) => readFile(new URL(path, import.meta.url), "utf8")),
  );
  assert.match(appBar, /ariaLabel="Trip sections"/);
  assert.match(appBar, /aria-current/);
  assert.match(appBar, /label: "Plan"/);
  assert.match(appBar, /label: "Ideas"/);
  assert.match(appBar, /useLinkStatus/);
  assert.match(appBar, /Opening \{label\}/);
  assert.match(planToolbar, /<TripAppBar[\s\S]*actions=\{<PlannerContextActions/);
  assert.match(planToolbar, /menuItems=\{[\s\S]*<PlannerContextMenuItems/);
  assert.match(planToolbar, /onRequestRemoveDay/);
  assert.match(compareWorkspace, /<QuickIdeaInput/);
  assert.doesNotMatch(compareWorkspace, /aria-label="Ideas filters"/);
  assert.doesNotMatch(compareWorkspace, /research-context-bar/);
  assert.doesNotMatch(routeState, /research-context-bar/);
  assert.match(compareWorkspace, /<TripMobileTabBar/);
  // The plan actions live inside the single app bar row; no second top bar may reappear.
  assert.doesNotMatch(contextBar, /aria-label="Plan context"|min-h-14|is-idle/);
  assert.doesNotMatch(contextBar, /TripSectionNav|TripMobileTabBar/);
  assert.doesNotMatch(appBar, /TripSectionNav/);
  assert.doesNotMatch(`${planPage}\n${comparePage}`, /TripSectionNav/);
  assert.doesNotMatch(planToolbar, /PlannerEditingToolbar/);
  assert.match(compareWorkspace, /<h1[\s\S]*value="Ideas"/);
  assert.doesNotMatch(compareWorkspace, /Save ideas before you plan/);
  assert.doesNotMatch(compareWorkspace, /trip\.title/);
  assert.match(menuAccountActions, /\{accountEmail\}/);
  assert.match(menuAccountActions, /Log out/);
  assert.match(barMenu, /Trip settings/);
  assert.match(barMenu, /Share trip/);
  assert.match(barMenu, /Delete trip/);
  assert.match(barMenu, /extraItems && \(onShareTrip \|\| onTripSettings \|\| onDeleteTrip\)/);
  assert.match(appBarOverlays, /<DeleteTripDialog/);
  assert.match(appBar, /countActiveSharePages\(tripId\)/);
  assert.match(appBar, /OPEN_SHARE_SETTINGS_EVENT/);
  assert.match(appBar, /PlannerSyncStatus/);
  assert.doesNotMatch(appBar, />Saved</);
  assert.doesNotMatch(appBar, /Open settings for/);
});

test("selection, Apply, and Revert use owner-authorized RPC boundaries with durable history", async () => {
  const serverActions = (
    await Promise.all(
      ["./actions.ts", "./plan-actions.ts"].map((path) =>
        readFile(new URL(path, import.meta.url), "utf8"),
      ),
    )
  ).join("\n");
  const planActions = (
    await Promise.all(
      [
        "./components/research-plan-actions.tsx",
        "./components/research-apply-dialogs.tsx",
        "./enqueue-booking-workflow.ts",
      ].map((path) => readFile(new URL(path, import.meta.url), "utf8")),
    )
  ).join("\n");
  const foundationMigration = await readFile(
    new URL(
      "../../../supabase/migrations/20260810154805_phase_6b_plan_selection_apply_revert.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const applyMigration = await readFile(
    new URL(
      "../../../supabase/migrations/20260811080457_research_apply_v2_schedule_and_details.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const readinessMigration = await readFile(
    new URL(
      "../../../supabase/migrations/20260811084649_harden_research_journey_readiness.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const migration = `${foundationMigration}\n${applyMigration}\n${readinessMigration}`;
  assert.doesNotMatch(serverActions, /export async function (select|clear)Research/);
  assert.match(serverActions, /rpc\("apply_research_item_to_variant_v3"/);
  assert.match(serverActions, /rpc\("revert_research_plan_application_v2"/);
  assert.doesNotMatch(planActions, /Select for Plan/);
  assert.match(planActions, /Apply to Plan/);
  assert.match(planActions, /We’ll update the Plan for you/);
  assert.match(planActions, /keep_extra_days/);
  assert.match(planActions, /enqueueBookingApplication\(owner, client, item, plan/);
  assert.match(planActions, /Revert/);
  assert.match(migration, /create table public\.variant_research_selections/);
  assert.match(migration, /create table public\.research_plan_applications/);
  assert.match(migration, /security definer/);
  assert.match(migration, /auth\.uid\(\)/);
  assert.match(migration, /for update/);
  assert.match(migration, /status = 'reverted'/);
  assert.match(migration, /select_research_item_for_variant/);
  assert.match(readinessMigration, /research_item_is_comparison_ready_v2/);
  assert.match(readinessMigration, /jsonb_array_length\(target_segments\) < 2/);
  assert.match(readinessMigration, /to authenticated/);
  assert.doesNotMatch(migration, /grant execute[^;]+to anon/);
});

test("Apply review offers large explicit target choices only when matching Plan items are ambiguous", async () => {
  const actions = await readFile(
    new URL("./components/research-plan-actions.tsx", import.meta.url),
    "utf8",
  );
  const dialog = await readFile(
    new URL("./components/research-apply-dialogs.tsx", import.meta.url),
    "utf8",
  );
  assert.match(actions, /targetItemId/);
  assert.match(actions, /day\.date === item\.start_date/);
  assert.match(dialog, /Which Plan item should be replaced\?/);
  assert.match(dialog, /type="radio"/);
  assert.match(dialog, /min-h-14/);
});

test("the same-row update path never creates a separate Option", async () => {
  const actions = await readFile(new URL("./actions.ts", import.meta.url), "utf8");
  assert.match(actions, /save_research_item_v3/);
  assert.match(actions, /requested_draft_session_id/);
  assert.doesNotMatch(actions, /research_options|create_research_option|sourceIdea/);
});

test("research writes and contextual capture cannot mutate Plan or Routes", async () => {
  const actions = await readFile(new URL("./actions.ts", import.meta.url), "utf8");
  const planner = await readFile(
    new URL("./components/planner-research-actions.tsx", import.meta.url),
    "utf8",
  );
  assert.match(planner, /runtime\.accept[\s\S]*Saved locally/);
  assert.doesNotMatch(
    `${actions}\n${planner}`,
    /router\.push|redirect\(|createItineraryItem|updateItineraryItem|saveDayRoute|GoogleRoutes/,
  );
  assert.doesNotMatch(actions, /day_route_calculations|itinerary_items/);
});

test("Trip detail shell contains document scrolling separately from Matrix rules", async () => {
  const styles = await readFile(
    new URL("../../app/trip-detail-workspace.css", import.meta.url),
    "utf8",
  );
  const plannerStyles = await readFile(
    new URL("../../app/planner-workspace.css", import.meta.url),
    "utf8",
  );
  assert.match(styles, /body:has\(\.trip-detail-page\)[\s\S]*overflow: hidden/);
  assert.match(styles, /trip-detail-scroller[\s\S]*overflow-anchor: none/);
  assert.match(
    plannerStyles,
    /planner-matrix[\s\S]*overscroll-behavior-x: none[\s\S]*overscroll-behavior-y: auto/,
  );
});

test("Ideas keeps sorting, comparison, and manual entry in one compact top toolbar", async () => {
  const categorySelector = await readFile(
    new URL("./components/category-selector.tsx", import.meta.url),
    "utf8",
  );
  const mobileCategoryPicker = await readFile(
    new URL("./components/mobile-category-picker.tsx", import.meta.url),
    "utf8",
  );
  const workspace = await readFile(
    new URL("./components/compare-workspace.tsx", import.meta.url),
    "utf8",
  );
  const dialog = await readFile(
    new URL("./components/research-item-dialog.tsx", import.meta.url),
    "utf8",
  );
  const route = await readFile(
    new URL("./components/trip-detail-route.tsx", import.meta.url),
    "utf8",
  );
  const sortMenu = await readFile(
    new URL("./components/research-sort-menu.tsx", import.meta.url),
    "utf8",
  );
  const toolbar = await readFile(
    new URL("./components/ideas-toolbar.tsx", import.meta.url),
    "utf8",
  );
  const quickPlace = await readFile(
    new URL("./components/quick-idea-place-confirmation.tsx", import.meta.url),
    "utf8",
  );
  assert.match(categorySelector, /aria-label="Price category"/);
  assert.match(categorySelector, /hidden w-28 min-w-0 sm:block lg:hidden/);
  assert.match(categorySelector, /hidden grid-cols-5 gap-1 rounded-xl bg-muted\/70 p-1 lg:grid/);
  assert.doesNotMatch(categorySelector, /grid-cols-2/);
  assert.match(mobileCategoryPicker, /SheetContent[\s\S]*side="adaptive"/);
  assert.match(mobileCategoryPicker, /min-h-16/);
  assert.match(mobileCategoryPicker, /Mobile price categories/);
  assert.match(mobileCategoryPicker, /safe-area-inset-bottom/);
  assert.match(workspace, /<QuickIdeaInput[\s\S]*<IdeaComparisons[\s\S]*<ResearchItemList/);
  assert.match(toolbar, /<ResearchSortMenu[\s\S]*<IdeaDetailsEntry/);
  assert.match(quickPlace, /PlaceAutocomplete/);
  assert.match(quickPlace, /Confirm location/);
  assert.doesNotMatch(workspace, /aria-label="Ideas filters"/);
  assert.doesNotMatch(workspace, /saved in Ideas &amp; Options|research-context-bar/);
  assert.match(workspace, /TripMobileTabBar/);
  assert.match(workspace, /: items;/);
  assert.match(workspace, /onSortChange=\{setSort\}/);
  assert.match(route, /\{appBar\}/);
  assert.match(sortMenu, /DropdownMenuContent/);
  assert.match(sortMenu, /min-h-11/);
  assert.match(dialog, /size-11 shrink-0 p-0 sm:h-11 sm:w-auto sm:px-4/);
  assert.match(dialog, /hidden sm:inline[\s\S]*Add price or idea/);
});

test("mobile Research chrome stays on one row and add forms use the shared progressive editor", async () => {
  const [
    workspace,
    planContext,
    planMenu,
    fields,
    dialog,
    form,
    values,
    journey,
    multiCity,
    schedule,
    segmentDetails,
    commonFields,
    dateRange,
    editorStyles,
    actions,
    migration,
  ] = await Promise.all([
    readFile(new URL("./components/compare-workspace.tsx", import.meta.url), "utf8"),
    readFile(new URL("../itinerary/components/planner-context-bar.tsx", import.meta.url), "utf8"),
    readFile(
      new URL("../itinerary/components/planner-context-menu-items.tsx", import.meta.url),
      "utf8",
    ),
    readFile(new URL("./components/research-item-fields.tsx", import.meta.url), "utf8"),
    readFile(new URL("./components/research-item-dialog.tsx", import.meta.url), "utf8"),
    readFile(new URL("./components/research-item-form.tsx", import.meta.url), "utf8"),
    readFile(new URL("./research-item-form-values.ts", import.meta.url), "utf8"),
    readFile(new URL("./components/research-journey-fields.tsx", import.meta.url), "utf8"),
    readFile(new URL("./components/research-multi-city-fields.tsx", import.meta.url), "utf8"),
    readFile(new URL("./components/research-schedule-fields.tsx", import.meta.url), "utf8"),
    readFile(new URL("./components/research-segment-detail-fields.tsx", import.meta.url), "utf8"),
    readFile(new URL("./components/research-item-common-fields.tsx", import.meta.url), "utf8"),
    readFile(new URL("./components/date-range-fields.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../app/planner-item-dialog.css", import.meta.url), "utf8"),
    readFile(new URL("./components/research-plan-actions.tsx", import.meta.url), "utf8"),
    readFile(
      new URL(
        "../../../supabase/migrations/20260811121345_detach_deleted_research_history.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  ]);
  assert.match(workspace, /<QuickIdeaInput[\s\S]*<ResearchItemList/);
  assert.doesNotMatch(workspace, /KnownCost|PlanCostBreakdown/);
  assert.doesNotMatch(planContext, /Known Cost ·/);
  assert.match(planContext, /PlanCostMenu/);
  assert.match(fields, /label="Hotel or area"/);
  assert.match(fields, /<DateRangeFields[\s\S]*endLabel="Check-out"/);
  assert.match(fields, /minimumNights=\{1\}/);
  assert.match(fields, /startLabel="Check-in"/);
  assert.match(fields, /Return to the pick-up location/);
  assert.match(fields, /name="returnToPickup"/);
  assert.match(values, /returnToPickup[\s\S]*originPlaceId[\s\S]*destinationPlaceId/);
  assert.match(dialog, /<PlannerEditorScreen/);
  assert.match(dialog, /editorKind="research"/);
  assert.match(form, /<PlannerEditorForm/);
  assert.match(form, /<PlannerEditorHeader/);
  assert.match(form, /<PlannerItemStepNav/);
  assert.match(journey, /label="From"[\s\S]*label="To"/);
  assert.doesNotMatch(journey, /Station or city/);
  assert.match(commonFields, /message=\{nameLabels\[category\]\}[\s\S]*message="optional"/);
  assert.doesNotMatch(commonFields, /Optional\. We’ll create/);
  assert.match(commonFields, /We’ll make a name from the details you add\./);
  assert.doesNotMatch(journey + multiCity + commonFields, /<details|Add times \(optional\)/);
  assert.match(schedule, /label="Departure"[\s\S]*label="Arrival"/);
  assert.match(schedule, /data-research-schedule-control/);
  assert.match(journey, /Airline & flight number/);
  assert.match(journey, /<T message="optional" \/>/);
  assert.match(segmentDetails, /placeholder="Airline"/);
  assert.match(segmentDetails, /placeholder="Flight number"/);
  assert.doesNotMatch(segmentDetails, /operating airline|rounded-xl border/);
  assert.doesNotMatch(journey, /Flight \{index \+ 1\}/);
  assert.match(dateRange, /showPicker/);
  assert.match(dateRange, /openDatePicker\(endRef\.current\)/);
  assert.match(
    editorStyles,
    /\.planner-item-dialog \{[\s\S]*height: var\(--planner-editor-viewport-height, 100dvh\) !important/,
  );
  assert.doesNotMatch(editorStyles, /data-editor-kind="research"\] \.planner-item-form-header/);
  assert.match(
    editorStyles,
    /data-editor-kind="research"[\s\S]*4rem \+ env\(safe-area-inset-bottom\)/,
  );
  assert.doesNotMatch(actions, /clearResearchSelection|Remove selection|<X/);
  assert.doesNotMatch(planMenu, /PlannerResearchActions|researchSourceItem/);
  assert.match(migration, /alter column source_research_item_id drop not null/);
  assert.match(migration, /on delete set null \(source_research_item_id\)/);
});

test("contextual Save captures canonical booking fields, places, prices, and every link", async () => {
  const [actions, capture, migration] = await Promise.all([
    readFile(new URL("./components/planner-research-actions.tsx", import.meta.url), "utf8"),
    readFile(new URL("./capture-plan-item.ts", import.meta.url), "utf8"),
    readFile(
      new URL(
        "../../../supabase/migrations/20260811181150_distribute_stay_costs_and_capture_links.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  ]);
  assert.match(actions, /capturePlanItemAsResearch/);
  assert.match(actions, /runtime\.accept[\s\S]*capturePlanItemAsResearch[\s\S]*Saved locally/);
  assert.match(capture, /item\.links/);
  assert.match(capture, /locationPlaceId: item\.place_id/);
  assert.match(capture, /arrivalTime|serviceNumber|checkOutDate|rentalReturn/);
  assert.match(capture, /addIsoDateDays\(checkInDate, 1\)/);
  assert.match(migration, /add column links jsonb not null default '\[\]'/);
  assert.match(migration, /jsonb_typeof\(links\) = 'array'/);
});

test("research attachments use draft sessions and transfer through Apply and Revert", async () => {
  const [form, attachments, uploadClient, migration] = await Promise.all([
    readFile(new URL("./components/research-item-form.tsx", import.meta.url), "utf8"),
    readFile(
      new URL("../attachments/components/research-attachments-section.tsx", import.meta.url),
      "utf8",
    ),
    readFile(new URL("../attachments/upload-client.ts", import.meta.url), "utf8"),
    readFile(
      new URL(
        "../../../supabase/migrations/20260823120000_research_item_attachments_and_segment_carriers.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  ]);
  assert.match(form, /useAttachmentEditSession/);
  assert.match(form, /targetKind: "research"/);
  assert.match(attachments, /entityId=\{item\.id\}[\s\S]*target="research"/);
  assert.match(uploadClient, /research\/\$\{researchItemId\}/);
  assert.match(
    migration,
    /num_nonnulls\(itinerary_item_id, research_item_id, research_application_id\) = 1/,
  );
  assert.match(migration, /copy_research_assets_to_items_v1/);
  assert.match(migration, /applied_from_research_application_id/);
  assert.match(migration, /Private Apply-time attachment snapshot/);
  assert.match(migration, /revert_research_plan_application_phase_attachment_transfer/);
});

test("Research journey Apply keeps canonical semantic titles and complete snapshots", async () => {
  const migration = await readFile(
    new URL(
      "../../../supabase/migrations/20260823220000_canonical_research_transport_titles.sql",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(migration, /apply_research_item_to_variant_v2_phase_canonical_transport_titles/);
  assert.match(migration, /set title = canonical_title/);
  assert.match(migration, /jsonb_set\(entry\.value, '\{after,title\}'/);
  assert.match(migration, /after_snapshot =/);
  assert.match(migration, /item\.details ->> 'mode' = source_category/);
  assert.match(migration, /source\.category in \('flight', 'train'\)/);
});

test("Applied is a one-time Plan snapshot refreshed after canonical mutations", async () => {
  const [migration, itemMutations, dayMutations, query] = await Promise.all([
    readFile(
      new URL(
        "../../../supabase/migrations/20260811185219_expire_research_apply_after_plan_change.sql",
        import.meta.url,
      ),
      "utf8",
    ),
    readFile(new URL("../itinerary/item-mutations.ts", import.meta.url), "utf8"),
    readFile(new URL("../itinerary/day-mutations.ts", import.meta.url), "utf8"),
    readFile(new URL("./research-query.ts", import.meta.url), "utf8"),
  ]);
  assert.match(migration, /generate_series\(required_start, required_end/);
  assert.match(migration, /one-time snapshot/);
  assert.match(migration, /item\.details ->> 'researchSourceId'/);
  assert.match(itemMutations, /refreshResearchWorkspace/);
  assert.match(dayMutations, /refreshResearchWorkspace/);
  assert.match(query, /refetchOnMount: "always"/);
  assert.match(query, /refetchType: "all"/);
});

test("Ideas evaluate a price expression during submission before blur", () => {
  for (const [expression, expected] of [
    ["(120 + 30) * 2", 300],
    ["12 - 12", 0],
  ] as const) {
    const form = new FormData();
    form.set("totalPriceAmount", expression);
    form.set("currency", "CNY");
    const input = researchItemInputFromForm({ category: "flight", form, tripId: ids.trip });
    assert.equal(input.totalPriceAmount, expected);
    assert.equal(input.title, `Flight · CNY ${expected}`);
    assert.equal(
      createResearchItemSchema.safeParse({ ...input, operationId: ids.operation }).success,
      true,
    );
  }
  assert.equal(
    researchItemInputFromForm({ category: "flight", form: new FormData(), tripId: ids.trip })
      .totalPriceAmount,
    null,
  );
  for (const expression of ["1 / 0", "12+"]) {
    const form = new FormData();
    form.set("totalPriceAmount", expression);
    assert.throws(
      () => researchItemInputFromForm({ category: "flight", form, tripId: ids.trip }),
      /price expression is incomplete/,
    );
    assert.equal(form.get("totalPriceAmount"), expression);
  }
});

test("comparison lists hide archived and other-plan flights without losing legacy rows", () => {
  const rows = [
    { id: "old" },
    { id: "other", flight_variant_id: "two" },
    { id: "gone", archived: true },
    { id: "local", flight_variant_id: "one" },
  ].map((item) => ({ ...item, category: "flight" })) as import("./types.ts").ResearchItem[];
  const shown = matchingPlanResearchItems(rows, {
    category: "flight",
    dayId: "day",
    variantId: "one",
  });
  assert.deepEqual(
    shown.map((row) => row.id),
    ["old", "local"],
  );
});
