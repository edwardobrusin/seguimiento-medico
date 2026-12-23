import { after, NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/auth/session";
import { formatApiError } from "@/lib/api-error";
import {
  TelegramNotificationService,
  type TelegramUpdatePayload,
} from "@/lib/services/telegram-notification.service";
import { NO_STORE_HEADERS, safeRevalidateHome } from "@/lib/vercel-cache";

export const dynamic = "force-dynamic";
export const preferredRegion = "iad1";

const telegramChatSchema = z.object({
  id: z.union([z.number(), z.string()]),
  type: z.string().optional(),
});

const telegramUserSchema = z.object({
  id: z.union([z.number(), z.string()]),
  first_name: z.string().optional(),
  username: z.string().optional(),
});

const telegramWebhookSchema = z
  .object({
    update_id: z.number().optional(),
    message: z
      .object({
        message_id: z.number().optional(),
        from: telegramUserSchema.optional(),
        chat: telegramChatSchema,
        text: z.string().optional(),
      })
      .optional(),
    callback_query: z
      .object({
        id: z.string().min(1),
        from: telegramUserSchema,
        message: z
          .object({
            message_id: z.number(),
            chat: telegramChatSchema,
            text: z.string().optional(),
          })
          .optional(),
        data: z.string().optional(),
      })
      .optional(),
  })
  .passthrough();

export async function POST(req: Request) {
  try {
    const url = new URL(req.url);
    const isLocalSimulation = url.searchParams.get("simulate") === "1";
    if (isLocalSimulation) {
      await requireAdmin();
    }

    const secretHeader = req.headers.get("x-telegram-bot-api-secret-token");
    const raw = await req.json();
    const update = telegramWebhookSchema.parse(raw) as TelegramUpdatePayload;

    const result = await TelegramNotificationService.handleWebhookUpdate(
      update,
      secretHeader,
      { skipSecretCheck: isLocalSimulation }
    );

    if (result.configMissing) {
      return NextResponse.json(
        { error: "Servicio de webhook no configurado." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    if (result.unauthorized) {
      return NextResponse.json(
        { error: result.message ?? "Unauthorized" },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    if (result.action && result.action !== "noop") {
      safeRevalidateHome();
      if (
        !isLocalSimulation &&
        (result.action === "restock_add" ||
          result.action === "ack_cluster" ||
          result.action === "ack_log_completed" ||
          result.action === "ack_log_partial")
      ) {
        after(async () => {
          try {
            await TelegramNotificationService.dispatchDueQueueOnly();
          } catch {
            // Entrega reactiva no bloqueante
          }
        });
      }
    }

    if (!isLocalSimulation && result.ok) {
      return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
    }

    return NextResponse.json(result, { headers: NO_STORE_HEADERS });
  } catch (err) {
    const { status, message } = formatApiError(
      err,
      "Error en webhook de Telegram."
    );
    return NextResponse.json(
      { error: message },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}
