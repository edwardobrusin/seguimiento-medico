import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthError, getActorLabel, requireSession } from "@/lib/auth/session";
import { formatApiError } from "@/lib/api-error";
import { PatientDossierService } from "@/lib/services/patient-dossier.service";
import { NO_STORE_HEADERS, safeRevalidateHome } from "@/lib/vercel-cache";
import {
  optionalNullableDateStr,
  optionalNullableNumber,
  optionalNullableString,
  preprocessNumericInput,
} from "@/lib/validation";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const preferredRegion = "iad1";

const providerFields = {
  name: z.string().trim().min(1).max(150),
  specialty: z.string().trim().min(1).max(120),
  clinic_or_center: optionalNullableString(180),
  city: optionalNullableString(100),
  phone: optionalNullableString(60),
  consultation_fee: optionalNullableNumber(z.number().min(0)),
  address: optionalNullableString(),
  notes: optionalNullableString(),
  is_active: z.boolean().default(true),
};

const dossierActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update_profile"),
    full_name: z.string().trim().min(1).max(150),
    birth_date: optionalNullableDateStr(),
    blood_type: optionalNullableString(10),
    weight_kg: optionalNullableNumber(z.number().positive().max(500)),
    height_cm: optionalNullableNumber(z.number().positive().max(300)),
    allergies: optionalNullableString(),
    chronic_conditions: optionalNullableString(),
    insurance_provider: optionalNullableString(150),
    insurance_policy: optionalNullableString(120),
    emergency_contact_name: optionalNullableString(150),
    emergency_contact_phone: optionalNullableString(60),
    emergency_contact_relation: optionalNullableString(80),
    general_notes: optionalNullableString(),
  }),
  z.object({
    action: z.literal("create_provider"),
    ...providerFields,
  }),
  z.object({
    action: z.literal("update_provider"),
    provider_id: z.string().uuid(),
    ...providerFields,
  }),
  z.object({
    action: z.literal("delete_provider"),
    provider_id: z.string().uuid(),
  }),
  z.object({
    action: z.literal("log_weight"),
    weight_kg: z.preprocess(
      preprocessNumericInput,
      z.number().positive().max(500)
    ),
    note: optionalNullableString(240),
  }),
  z.object({
    action: z.literal("delete_weight_log"),
    id: z.string().uuid(),
  }),
]);

export async function POST(req: Request) {
  try {
    const session = await requireSession();
    const raw = await req.json();
    const body = dossierActionSchema.parse(raw);

    if (
      (body.action === "delete_provider" ||
        body.action === "delete_weight_log") &&
      session.role !== "ADMIN"
    ) {
      throw new AuthError(
        403,
        body.action === "delete_weight_log"
          ? "No cuentas con autorizacion para eliminar registros de peso."
          : "No cuentas con autorizacion para eliminar especialistas o proveedores."
      );
    }
    if (
      body.action === "update_provider" &&
      body.is_active === false &&
      session.role !== "ADMIN"
    ) {
      throw new AuthError(
        403,
        "Solo el administrador puede desactivar especialistas o centros."
      );
    }
    const actor = getActorLabel(session);

    if (body.action === "update_profile") {
      const profile = await PatientDossierService.updatePatientProfile(
        body,
        actor
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, profile },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "create_provider") {
      const provider = await PatientDossierService.createCareProvider(
        body,
        actor
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, provider },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "update_provider") {
      const provider = await PatientDossierService.updateCareProvider(
        body.provider_id,
        body,
        actor,
        { role: session.role }
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, provider },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "log_weight") {
      const weight_log = await PatientDossierService.upsertDailyWeight({
        weight_kg: body.weight_kg,
        note: body.note ?? null,
        recorded_by: actor,
      });
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, weight_log },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "delete_weight_log") {
      const result = await PatientDossierService.deleteWeightLog(
        body.id,
        actor
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, ...result },
        { headers: NO_STORE_HEADERS }
      );
    }

    const result = await PatientDossierService.deleteCareProvider(
      body.provider_id,
      actor
    );
    safeRevalidateHome();
    return NextResponse.json(
      { ok: true, ...result },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const { status, message } = formatApiError(
      err,
      "Error en expediente clinico."
    );
    return NextResponse.json(
      { error: message },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}
