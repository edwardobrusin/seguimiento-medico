import { z } from "zod";
import { AuthError } from "@/lib/auth/session";
import type { UserRole } from "@/lib/types/clinical";
import { optionalNullableNumber, optionalNullableString } from "@/lib/validation";

export const intakeActionSchema = z.discriminatedUnion("action", [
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

export type IntakeActionInput = z.infer<typeof intakeActionSchema>;

export function assertIntakeActionPermission(
  role: UserRole,
  body: IntakeActionInput
): void {
  if (role === "ADMIN") return;
  if (body.action === "delete_log") {
    throw new AuthError(
      403,
      "No cuentas con autorizacion para eliminar registros de toma."
    );
  }
  if (body.action === "update_observation") {
    throw new AuthError(403, "Esta accion no esta disponible en este perfil.");
  }
  if (
    body.action === "confirm_single" &&
    body.status !== "TAKEN" &&
    body.status !== "DELAYED"
  ) {
    throw new AuthError(403, "Esta accion no esta disponible en este perfil.");
  }
}
