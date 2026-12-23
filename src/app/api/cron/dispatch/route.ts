import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { DomainError } from "@/lib/api-error";
import { TelegramNotificationService } from "@/lib/services/telegram-notification.service";
import { NO_STORE_HEADERS, safeRevalidateHome } from "@/lib/vercel-cache";

export const dynamic = "force-dynamic";
export const preferredRegion = "iad1";

function timingSafeEqualSecrets(provided: string, expected: string): boolean {
  const hProvided = createHash("sha256").update(provided, "utf8").digest();
  const hExpected = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(hProvided, hExpected);
}

/**
 * Dispatches queued Telegram notifications when invoked with a valid CRON_SECRET bearer token.
 */
async function handleCronDispatch(req: Request) {
  const cronSecret = process.env.CRON_SECRET?.trim();
  const authHeader = req.headers.get("authorization") ?? "";

  if (!cronSecret || !timingSafeEqualSecrets(authHeader, `Bearer ${cronSecret}`)) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized" },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  const startMs = Date.now();
  try {
    const result =
      await TelegramNotificationService.dispatchQueuedNotifications();

    if (result.dispatched > 0) {
      safeRevalidateHome();
    }

    return NextResponse.json(
      {
        ok: true,
        dispatched_count: result.dispatched,
        failed_count: result.failed,
        errors: result.errors,
        execution_ms: Date.now() - startMs,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const status = err instanceof DomainError ? err.status : 500;
    const message =
      err instanceof DomainError
        ? err.message
        : "Error interno en despachador cron.";
    return NextResponse.json(
      { ok: false, error: message },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}

export async function GET(req: Request) {
  return handleCronDispatch(req);
}

export async function POST(req: Request) {
  return handleCronDispatch(req);
}
