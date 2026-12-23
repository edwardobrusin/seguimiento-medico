import { after, NextResponse } from "next/server";
import { z } from "zod";
import { AuthError, getActorLabel, requireSession } from "@/lib/auth/session";
import { formatApiError } from "@/lib/api-error";
import { DoseClusteringService } from "@/lib/services/dose-clustering.service";
import { TelegramNotificationService } from "@/lib/services/telegram-notification.service";
import { NO_STORE_HEADERS, safeRevalidateHome } from "@/lib/vercel-cache";
import { optionalNullableNumber, optionalNullableString } from "@/lib/validation";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const preferredRegion = "iad1";

const intakeActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("confirm_cluster"),
    cluster_id: z.string().uuid(),
    date_str: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    recorded_by: z.string().min(1).max(100).optional(),
  }),
  z.object({
    action: z.literal("confirm_single"),
    intake_log_id: z.string().uuid(),
    status: z.enum(["PENDING", "TAKEN", "DELAYED", "SKIPPED"]),
    recorded_by: z.string().min(1).max(100).optional(),
    observations: z.string().max(500).optional(),
  }),
  z.object({
    action: z.literal("update_observation"),
    intake_log_id: z.string().uuid(),
    observations: z.string().max(500),
  }),
  z.object({
    action: z.literal("delete_log"),
    intake_log_id: z.string().uuid(),
  }),
  z.object({
    action: z.literal("restock"),
    medication_id: z.string().uuid(),
    quantity: z.coerce.number().positive(),
    package_price: optionalNullableNumber(z.number().min(0)),
    units_per_package: optionalNullableNumber(z.number().positive()),
    expense_amount: optionalNullableNumber(z.number().min(0)),
    provider_or_pharmacy: optionalNullableString(150),
    payment_method: optionalNullableString(60),
    log_expense: z.boolean().optional(),
  }),
]);

export async function POST(req: Request) {
  try {
    const session = await requireSession();
    const raw = await req.json();
    const body = intakeActionSchema.parse(raw);

    if (body.action === "delete_log" && session.role !== "ADMIN") {
      throw new AuthError(
        403,
        "No cuentas con autorizacion para eliminar registros de toma."
      );
    }
    const actor = getActorLabel(session);

    if (body.action === "confirm_cluster") {
      const result = await DoseClusteringService.confirmClusterIntake(
        body.cluster_id,
        body.date_str,
        actor
      );
      safeRevalidateHome();
      if (result.restockTriggered.length > 0) {
        after(async () => {
          try {
            await TelegramNotificationService.dispatchDueQueueOnly();
          } catch {
            // Entrega reactiva no bloqueante
          }
        });
      }
      return NextResponse.json(
        { ok: true, ...result },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "confirm_single") {
      await DoseClusteringService.confirmSingleIntakeLog(
        body.intake_log_id,
        body.status,
        actor,
        body.observations
      );
      safeRevalidateHome();
      if (body.status === "TAKEN") {
        after(async () => {
          try {
            await TelegramNotificationService.dispatchDueQueueOnly();
          } catch {
            // Entrega reactiva no bloqueante
          }
        });
      }
      return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
    }

    if (body.action === "update_observation") {
      await DoseClusteringService.updateIntakeObservation(
        body.intake_log_id,
        body.observations.trim() || null
      );
      safeRevalidateHome();
      return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
    }

    if (body.action === "delete_log") {
      const result = await DoseClusteringService.deleteIntakeLog(
        body.intake_log_id,
        actor
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, ...result },
        { headers: NO_STORE_HEADERS }
      );
    }

    const medication = await DoseClusteringService.restockMedication(
      body.medication_id,
      body.quantity,
      actor,
      {
        origin: "WEB",
        role: session.role,
        package_price: body.package_price ?? null,
        units_per_package: body.units_per_package ?? null,
        expense_amount: body.expense_amount ?? null,
        provider_or_pharmacy: body.provider_or_pharmacy ?? null,
        payment_method: body.payment_method ?? null,
        log_expense: body.log_expense ?? false,
      }
    );
    safeRevalidateHome();
    if (session.role === "PATIENT") {
      after(async () => {
        try {
          await TelegramNotificationService.dispatchDueQueueOnly();
        } catch {
          // Entrega reactiva no bloqueante
        }
      });
    }
    return NextResponse.json(
      { ok: true, medication },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const { status, message } = formatApiError(
      err,
      "Error al procesar confirmacion."
    );
    return NextResponse.json(
      { error: message },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}
