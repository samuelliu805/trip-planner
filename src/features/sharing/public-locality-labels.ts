import type { Locale } from "../i18n/config.ts";
import type { PublicItinerary } from "./types.ts";

// Only translate locality components with country evidence. Never translate
// free text such as an activity called "Date", a street address or a trip title.
const municipalities = new Map([
  ["date", "伊达市"],
  ["date city", "伊达市"],
  ["伊達市", "伊达市"],
  ["chitose", "千岁市"],
  ["rusutsu", "留寿都村"],
  ["toyako", "洞爷湖町"],
  ["kutchan", "俱知安町"],
  ["niseko", "二世谷町"],
  ["sapporo", "札幌市"],
  ["otaru", "小樽市"],
  ["hakodate", "函馆市"],
  ["noboribetsu", "登别市"],
  ["obanazawa", "尾花泽市"],
  ["yamagata", "山形市"],
  ["sendai", "仙台市"],
]);

function municipality(name: string, locale: Locale) {
  const key = name
    .normalize("NFD")
    .replace(/\u0304/g, "")
    .trim()
    .toLowerCase();
  if (locale === "zh-CN") return municipalities.get(key) ?? name;
  return key === "date" ? "Date City" : name;
}

/** Display only. Route coordinates, item identities and the published snapshot stay intact. */
export function publicLocalityLabels(itinerary: PublicItinerary, locale: Locale): PublicItinerary {
  const labels = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const { items } of itinerary.days) {
    for (const { place } of items) {
      const name = place?.localityName?.trim();
      if (!name) continue;
      if (place?.countryCode !== "JP") ambiguous.add(name);
      else labels.set(name, municipality(name, locale));
    }
  }
  if (!labels.size) return itinerary;
  const label = (name: string) =>
    ambiguous.has(name.trim()) ? name : (labels.get(name.trim()) ?? name);
  return {
    ...itinerary,
    metadata: { ...itinerary.metadata, coverCities: itinerary.metadata.coverCities.map(label) },
    citySequence: itinerary.citySequence.map((city) => ({ ...city, name: label(city.name) })),
    days: itinerary.days.map((day) => ({
      ...day,
      city: day.city && label(day.city),
      primaryLocality: day.primaryLocality && label(day.primaryLocality),
      localities: day.localities?.map(label),
      departureCity: day.departureCity && label(day.departureCity),
      cityPhotoSource: day.cityPhotoSource && {
        ...day.cityPhotoSource,
        name: label(day.cityPhotoSource.name),
      },
      items: day.items.map((item) => {
        const place = item.place;
        return place?.localityName && place.countryCode === "JP"
          ? { ...item, place: { ...place, localityName: municipality(place.localityName, locale) } }
          : item;
      }),
    })),
  };
}
