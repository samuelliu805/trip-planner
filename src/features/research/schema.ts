import { z } from "zod";

import { placeSnapshotSchema } from "../itinerary/item-schema.ts";

import { researchCategories } from "./types.ts";
import { flightArrivalLooksLate } from "./flight-date-validity.ts";

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((value) => value || null);

const optionalUrl = z
  .string()
  .trim()
  .max(2048)
  .url("Enter a complete http:// or https:// link.")
  .refine((value) => /^https?:\/\//i.test(value), "Enter a complete http:// or https:// link.")
  .optional()
  .nullable()
  .or(z.literal(""))
  .transform((value) => value || null);

const optionalUuid = z.uuid().optional().nullable();
const telemetryOperationId = z.uuid();
const optionalTime = z
  .union([z.literal(""), z.iso.time({ precision: -1 }), z.iso.time({ precision: 0 })])
  .optional()
  .nullable()
  .transform((value) => (value ? value.slice(0, 5) : null));
const optionalCount = (minimum: number, maximum: number) =>
  z.number().int().min(minimum).max(maximum).optional().nullable();

// Keep carrier, codeshare and provider extensions when editing an existing segment.
export const researchSegmentSchema = z.looseObject({
  arrivalDate: z.iso.date().optional().nullable(),
  arrivalTime: optionalTime,
  carrier: optionalText(120),
  departureDate: z.iso.date(),
  departureTime: optionalTime,
  destination: z.string().trim().min(1, "Add the segment destination.").max(200),
  destinationPlace: placeSnapshotSchema.optional().nullable(),
  origin: z.string().trim().min(1, "Add the segment origin.").max(200),
  originPlace: placeSnapshotSchema.optional().nullable(),
  journeyIndex: z.number().int().min(0).max(11).optional(),
  serviceNumber: optionalText(80),
});

export const researchLinkSchema = z.object({
  label: z.string().trim().min(1).max(80),
  url: z
    .string()
    .trim()
    .max(2048)
    .url()
    .refine((value) => /^https?:\/\//i.test(value), "Use an http:// or https:// link."),
});

const researchItemFields = {
  flightVariantId: z.uuid().optional(),
  adultCount: optionalCount(1, 20),
  category: z.enum(researchCategories),
  childCount: optionalCount(0, 20),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "Choose a three-letter currency.")
    .optional()
    .nullable(),
  dayId: optionalUuid,
  destinationText: optionalText(200),
  destinationPlaceId: optionalUuid,
  destinationPlaceSnapshot: placeSnapshotSchema.optional().nullable(),
  endDate: z.iso.date().optional().nullable(),
  endTime: optionalTime,
  itemId: optionalUuid,
  journeyType: z.enum(["one_way", "round_trip", "multi_city"]).optional().nullable(),
  links: z.array(researchLinkSchema).max(12).optional().default([]),
  locationText: optionalText(200),
  locationPlaceId: optionalUuid,
  locationPlaceSnapshot: placeSnapshotSchema.optional().nullable(),
  note: optionalText(5000),
  originText: optionalText(200),
  originPlaceId: optionalUuid,
  originPlaceSnapshot: placeSnapshotSchema.optional().nullable(),
  roomCount: optionalCount(1, 10),
  segments: z.array(researchSegmentSchema).max(12).optional().default([]),
  sourceUrl: optionalUrl,
  startDate: z.iso.date().optional().nullable(),
  startTime: optionalTime,
  title: optionalText(300),
  totalPriceAmount: z.number().min(0).max(9_999_999_999.99).optional().nullable(),
  tripId: z.uuid(),
  draftSessionId: z.uuid().optional(),
  operationId: telemetryOperationId,
};

function validateResearchItem(
  value: {
    adultCount?: number | null;
    category: (typeof researchCategories)[number];
    childCount?: number | null;
    currency?: string | null;
    endDate?: string | null;
    note?: string | null;
    sourceUrl?: string | null;
    startDate?: string | null;
    title?: string | null;
    totalPriceAmount?: number | null;
    segments?: Array<{ arrivalDate?: string | null; departureDate: string }>;
    roomCount?: number | null;
  },
  context: z.RefinementCtx,
) {
  if (value.category === "rental" && (value.adultCount != null || value.childCount != null))
    context.addIssue({
      code: "custom",
      message: "Traveler counts do not apply to a rental car.",
      path: ["adultCount"],
    });
  if (value.category !== "stay" && value.roomCount != null)
    context.addIssue({
      code: "custom",
      message: "Room count applies only to a stay.",
      path: ["roomCount"],
    });
  if (!value.title && !value.sourceUrl && !value.note)
    context.addIssue({
      code: "custom",
      message: "Add a name, link, or note.",
      path: ["title"],
    });
  if (value.totalPriceAmount !== null && value.totalPriceAmount !== undefined && !value.currency)
    context.addIssue({ code: "custom", message: "Choose a currency.", path: ["currency"] });
  if (value.endDate && value.startDate && value.endDate < value.startDate)
    context.addIssue({
      code: "custom",
      message: "The end date must be on or after the start date.",
      path: ["endDate"],
    });
  for (const [index, segment] of (value.segments ?? []).entries()) {
    if (
      segment.arrivalDate &&
      segment.arrivalDate < segment.departureDate &&
      (value.category !== "flight" ||
        Date.parse(segment.departureDate) - Date.parse(segment.arrivalDate) > 86400000)
    )
      context.addIssue({
        code: "custom",
        message: "Arrival must be on or after departure.",
        path: ["segments", index, "arrivalDate"],
      });
    if (
      value.category === "flight" &&
      flightArrivalLooksLate(segment.departureDate, segment.arrivalDate)
    )
      context.addIssue({
        code: "custom",
        message: "Flight arrival is more than two days after departure. Check the year.",
        path: ["segments", index, "arrivalDate"],
      });
  }
}

export const createResearchItemSchema = z
  .object(researchItemFields)
  .superRefine(validateResearchItem);
export const updateResearchItemSchema = z
  .object({ ...researchItemFields, expectedVersion: z.number().int().positive(), id: z.uuid() })
  .superRefine(validateResearchItem);
export const deleteResearchItemSchema = z.object({
  category: z.enum(researchCategories),
  expectedVersion: z.number().int().positive(),
  id: z.uuid(),
  operationId: telemetryOperationId,
  tripId: z.uuid(),
});
export const researchSelectionSchema = z.object({
  researchItemId: z.uuid(),
  tripId: z.uuid(),
  variantId: z.uuid(),
});
export const researchApplySchema = researchSelectionSchema.extend({
  category: z.enum(researchCategories),
  expectedVersion: z.number().int().positive(),
  operationId: telemetryOperationId,
  scheduleChoice: z.enum(["automatic", "keep_extra_days"]).default("automatic"),
  targetItemId: z.uuid().optional().nullable(),
  expectedVariantVersion: z.number().int().positive().optional(),
  expectedContentVersion: z.number().int().positive().optional(),
  expectedDaysVersion: z.number().int().positive().optional(),
  expectedItemsVersion: z.number().int().positive().optional(),
});
export const researchApplicationSchema = z.object({
  applicationId: z.uuid(),
  category: z.enum(researchCategories),
  expectedVersion: z.number().int().positive(),
  operationId: telemetryOperationId,
  tripId: z.uuid(),
});
export const researchWorkspaceSchema = z.object({ tripId: z.uuid(), variantId: z.uuid() });

export type CreateResearchItemInput = z.input<typeof createResearchItemSchema>;
export type UpdateResearchItemInput = z.input<typeof updateResearchItemSchema>;
