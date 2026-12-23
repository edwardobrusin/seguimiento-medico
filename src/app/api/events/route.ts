import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthError, getActorLabel, requireSession } from "@/lib/auth/session";
import { formatApiError } from "@/lib/api-error";
import { ClinicalEventsService } from "@/lib/services/clinical-events.service";
import { NO_STORE_HEADERS, safeRevalidateHome } from "@/lib/vercel-cache";
import {
  optionalNullableNumber,
  optionalNullableString,
  optionalNullableUuid,
} from "@/lib/validation";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const preferredRegion = "iad1";

const eventFields = {
  title: z.string().trim().min(1).max(200),
  category: z.enum(["APPOINTMENT", "INJECTION", "LAB_TEST", "PROCEDURE", "OTHER"]),
  specialist_or_center: optionalNullableString(150),
  location_address: optionalNullableString(),
  event_datetime: z.string().min(1),
  is_recurring: z.boolean().default(false),
  recurrence_interval_days: optionalNullableNumber(z.number().int().positive()),
  medication_id: optionalNullableUuid(),
  preparation_instructions: optionalNullableString(),
  estimated_cost: optionalNullableNumber(z.number().min(0)),
  periodicity_label: optionalNullableString(80),
  date_is_estimated: z.boolean().default(false),
  notes: optionalNullableString(),
};

const eventActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    ...eventFields,
  }),
  z.object({
    action: z.literal("update"),
    event_id: z.string().uuid(),
    actual_cost: optionalNullableNumber(z.number().min(0)),
    ...eventFields,
  }),
  z.object({
    action: z.literal("complete"),
    event_id: z.string().uuid(),
    recorded_by: z.string().min(1).max(100).optional(),
    actual_cost: optionalNullableNumber(z.number().min(0)),
    notes: optionalNullableString(),
    log_expense: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("reschedule"),
    event_id: z.string().uuid(),
    event_datetime: z.string().min(1),
  }),
  z.object({
    action: z.literal("reopen"),
    event_id: z.string().uuid(),
  }),
  z.object({
    action: z.literal("delete"),
    event_id: z.string().uuid(),
  }),
]);

export async function POST(req: Request) {
  try {
    const session = await requireSession();
    const raw = await req.json();
    const body = eventActionSchema.parse(raw);

    if (body.action === "delete" && session.role !== "ADMIN") {
      throw new AuthError(
        403,
        "No cuentas con autorizacion para eliminar eventos clinicos."
      );
    }
    const actor = getActorLabel(session);

    if (body.action === "create") {
      const event = await ClinicalEventsService.createClinicalEvent(
        body,
        actor
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, event },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "update") {
      const event = await ClinicalEventsService.updateClinicalEvent(
        body.event_id,
        body,
        actor
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, event },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "complete") {
      const result = await ClinicalEventsService.completeClinicalEvent(
        body.event_id,
        actor,
        {
          actual_cost: body.actual_cost ?? null,
          notes: body.notes ?? null,
          log_expense: body.log_expense,
        }
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, ...result },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "reopen") {
      const event = await ClinicalEventsService.reopenClinicalEvent(
        body.event_id,
        actor
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, event },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "delete") {
      const result = await ClinicalEventsService.deleteClinicalEvent(
        body.event_id,
        actor
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, ...result },
        { headers: NO_STORE_HEADERS }
      );
    }

    const event = await ClinicalEventsService.rescheduleClinicalEvent(
      body.event_id,
      body.event_datetime,
      actor
    );
    safeRevalidateHome();
    return NextResponse.json(
      { ok: true, event },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const { status, message } = formatApiError(
      err,
      "Error al procesar evento clinico."
    );
    return NextResponse.json(
      { error: message },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}
