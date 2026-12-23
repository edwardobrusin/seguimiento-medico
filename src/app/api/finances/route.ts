import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthError, getActorLabel, requireSession } from "@/lib/auth/session";
import { formatApiError } from "@/lib/api-error";
import { FinancialPlannerService } from "@/lib/services/financial-planner.service";
import { NO_STORE_HEADERS, safeRevalidateHome } from "@/lib/vercel-cache";
import {
  optionalNullableDateStr,
  optionalNullableNumber,
  optionalNullableString,
  optionalNullableUuid,
} from "@/lib/validation";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const preferredRegion = "iad1";

const expenseFields = {
  title: z.string().trim().min(1).max(200),
  category: z.enum([
    "MEDICATION",
    "APPOINTMENT",
    "LAB_TEST",
    "IMAGING",
    "PROCEDURE",
    "THERAPY",
    "INSURANCE",
    "OTHER",
  ]),
  status: z.enum(["PAID", "PLANNED", "CANCELLED"]).default("PAID"),
  amount: z.coerce.number().min(0),
  expense_date: z.string().min(8),
  quincena_label: optionalNullableString(40),
  medication_id: optionalNullableUuid(),
  clinical_event_id: optionalNullableUuid(),
  packages_purchased: optionalNullableNumber(z.number().min(0)),
  units_added: optionalNullableNumber(z.number().min(0)),
  provider_or_pharmacy: optionalNullableString(150),
  payment_method: optionalNullableString(60),
  receipt_reference: optionalNullableString(120),
  notes: optionalNullableString(),
};

const financesActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update_settings"),
    currency: z.string().max(10).default("MXN"),
    pay_schedule_type: z.enum([
      "QUINCENAL_15_30",
      "QUINCENAL_1_15",
      "CUSTOM_DAYS",
      "CATORCENAL",
    ]),
    payday_1: z.coerce.number().int().min(1).max(31).default(15),
    payday_2: z.coerce.number().int().min(1).max(31).default(30),
    biweekly_anchor_date: optionalNullableDateStr(),
    quincenal_budget_cap: optionalNullableNumber(z.number().min(0)),
    monthly_budget_cap: optionalNullableNumber(z.number().min(0)),
    safety_buffer_days: z.coerce.number().int().min(1).max(60).default(7),
    planning_horizon_quincenas: z.coerce.number().int().min(2).max(12).default(6),
    include_events_in_plan: z.boolean().default(true),
  }),
  z.object({
    action: z.literal("create_expense"),
    ...expenseFields,
  }),
  z.object({
    action: z.literal("update_expense"),
    expense_id: z.string().uuid(),
    ...expenseFields,
  }),
  z.object({
    action: z.literal("delete_expense"),
    expense_id: z.string().uuid(),
  }),
  z.object({
    action: z.literal("execute_planned_purchase"),
    medication_id: z.string().uuid(),
    packages: z.coerce.number().positive().default(1),
    units_override: optionalNullableNumber(z.number().positive()),
    package_price: optionalNullableNumber(z.number().min(0)),
    total_amount: z.coerce.number().min(0),
    purchase_date: z.string().optional(),
    quincena_label: optionalNullableString(40),
    provider_or_pharmacy: optionalNullableString(150),
    payment_method: optionalNullableString(60),
    notes: optionalNullableString(),
  }),
]);

export async function POST(req: Request) {
  try {
    const session = await requireSession();
    const raw = await req.json();
    const body = financesActionSchema.parse(raw);

    if (body.action === "delete_expense" && session.role !== "ADMIN") {
      throw new AuthError(
        403,
        "No cuentas con autorizacion para eliminar gastos clinicos."
      );
    }
    if (
      body.action === "update_expense" &&
      body.status === "CANCELLED" &&
      session.role !== "ADMIN"
    ) {
      throw new AuthError(
        403,
        "Solo el administrador puede cancelar gastos clinicos."
      );
    }
    const actor = getActorLabel(session);

    if (body.action === "update_settings") {
      const settings = await FinancialPlannerService.updateFinancialSettings(
        body,
        actor
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, settings },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "create_expense") {
      const expense = await FinancialPlannerService.createExpense(body, actor);
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, expense },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "update_expense") {
      const expense = await FinancialPlannerService.updateExpense(
        body.expense_id,
        body,
        actor,
        { role: session.role }
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, expense },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (body.action === "delete_expense") {
      const result = await FinancialPlannerService.deleteExpense(
        body.expense_id,
        actor
      );
      safeRevalidateHome();
      return NextResponse.json(
        { ok: true, ...result },
        { headers: NO_STORE_HEADERS }
      );
    }

    const result = await FinancialPlannerService.executePlannedPurchase(body, {
      role: session.role,
      actor,
    });
    safeRevalidateHome();
    return NextResponse.json(
      { ok: true, ...result },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const { status, message } = formatApiError(
      err,
      "Error en modulo financiero."
    );
    return NextResponse.json(
      { error: message },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}
