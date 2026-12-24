import { z } from "zod";
import { placeSnapshotSchema } from "../itinerary/item-schema";
import { researchLinkSchema } from "../research/schema";
import { pageCursor, resourceId } from "./regional-handles";

const text = (max: number) => z.string().trim().min(1).max(max).nullable();
const time = z.iso.time({ precision: -1 }).nullable();
const day = z.iso.date().nullable();
const segment = z.strictObject({
  origin: z.string().trim().min(1).max(200),
  destination: z.string().trim().min(1).max(200),
  departureDate: z.iso.date(),
  departureTime: time.optional(),
  arrivalDate: day.optional(),
  arrivalTime: time.optional(),
  journeyIndex: z.int().min(0).max(11).optional(),
  originPlace: placeSnapshotSchema.nullable().optional(),
  destinationPlace: placeSnapshotSchema.nullable().optional(),
  carrier: text(120).optional().describe("Marketing carrier"),
  serviceNumber: text(80).optional().describe("Marketing number, preserve leading zeros"),
  operatingCarrier: text(120).optional(),
  operatingNumber: text(80).optional(),
  codeshares: z.array(z.string().max(80)).max(20).optional(),
  departureTerminal: text(80).optional(),
  arrivalTerminal: text(80).optional(),
  departureTimezone: text(80).optional(),
  arrivalTimezone: text(80).optional(),
  cabin: text(80).optional(),
});
const details = z
  .strictObject({
    cabin: text(80),
    fare_product: text(200),
    carry_on: text(500),
    checked_baggage: text(500),
    changes: text(1000),
    refunds: text(1000),
    infant_count: z.int().min(0).max(20),
    availability: z.enum(["available", "sold_out", "unknown", "unavailable"]),
    checked_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .partial();
const fields = z
  .strictObject({
    title: text(300),
    note: text(5000),
    source_url: z
      .url({ protocol: /^https?$/ })
      .max(2048)
      .nullable(),
    links: z.array(researchLinkSchema).max(12),
    journey_type: z.enum(["one_way", "round_trip", "multi_city"]).nullable(),
    adult_count: z.int().min(1).max(20).nullable(),
    child_count: z.int().min(0).max(20).nullable(),
    total_price_amount: z
      .number()
      .min(0)
      .max(9999999999.99)
      .multipleOf(0.01)
      .nullable()
      .describe("Total for all passengers and legs. Clear currency too when clearing price."),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
    start_date: day,
    end_date: day,
    start_time: time,
    end_time: time,
    origin_text: text(200),
    destination_text: text(200),
    location_text: text(200),
    origin_place_id: resourceId.nullable(),
    destination_place_id: resourceId.nullable(),
    location_place_id: resourceId.nullable(),
    segments: z
      .array(segment)
      .max(12)
      .describe("Full ordered replacement. Prefer segment_patches for individual fields."),
    flight_details: details,
  })
  .partial();
const patch = fields
  .extend({
    archived: z.boolean().optional().describe("Explicit false restores an archived candidate."),
    segment_patches: z
      .array(
        z.strictObject({
          index: z.int().min(0).max(11),
          fields: segment.partial(),
        }),
      )
      .min(1)
      .max(12)
      .optional(),
  })
  .refine(
    (v) => !(v.segments && v.segment_patches),
    "Choose replacement or partial segment edits.",
  );
const scope = { trip_id: resourceId, variant_id: resourceId };
const identity = { idea_id: resourceId };
const existing = { ...identity, expected_revision: z.string().regex(/^[1-9]\d{0,18}$/) };
const write = { ...scope, idempotency_key: z.string().min(8).max(128) };
const change = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("create"), fields }),
  z.strictObject({ op: z.literal("update"), ...existing, patch }),
  z.strictObject({ op: z.literal("archive"), ...existing }),
]);

export const flightSchemas = {
  trip_flight_idea_list: z.strictObject({
    ...scope,
    idea_ids: z.array(resourceId).min(1).max(50).optional(),
    include_archived: z.boolean().default(false),
    cursor: pageCursor.optional(),
    limit: z.int().min(1).max(50).default(50),
  }),
  trip_flight_idea_get: z.strictObject({ ...scope, ...identity }),
  trip_flight_idea_create: z.strictObject({ ...write, fields }),
  trip_flight_idea_update: z.strictObject({ ...write, ...existing, patch }),
  trip_flight_idea_archive: z.strictObject({ ...write, ...existing }),
  trip_flight_idea_apply_changes: z.strictObject({
    ...write,
    dry_run: z.boolean(),
    changes: z.array(change).min(1).max(50),
  }),
};

export const flightDescriptions = {
  trip_flight_idea_list:
    "Read full flight comparison candidates in this trip and variant. Optional idea_ids for batch reads. These are neither personal library ideas nor Plan items. Match all segments, local dates, passengers, cabin and fare. Never guess among matches.",
  trip_flight_idea_get:
    "Read one flight candidate by stable idea_id, including archived status, revision, links, places and attachment metadata.",
  trip_flight_idea_create:
    "Create a comparison candidate only. Supply title, note or source_url. Price totals cover everyone. Use local airport dates and times. Use a retry-stable key.",
  trip_flight_idea_update:
    "Patch only changed fields by idea_id and revision. Use segment_patches by zero-based index. Explicit archived=false restores. Never applies to a Plan.",
  trip_flight_idea_archive:
    "Reversibly hide a comparison candidate. Does not change Plan bookings.",
  trip_flight_idea_apply_changes:
    "Preview with dry_run=true, inspect each before/after, then send changes with dry_run=false and a fresh key. Independent outcomes per entry. Reread conflicts, never overwrite. One operation per idea_id.",
};
