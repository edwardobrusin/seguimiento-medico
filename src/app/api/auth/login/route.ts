import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthService } from "@/lib/services/auth.service";
import { setSessionCookie } from "@/lib/auth/session";
import { formatApiError } from "@/lib/api-error";
import { NO_STORE_HEADERS } from "@/lib/vercel-cache";

export const dynamic = "force-dynamic";
export const preferredRegion = "iad1";

const loginSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(200),
});

function getNormalizedClientIp(req: Request): string {
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.toLowerCase().slice(0, 80);
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first.toLowerCase().slice(0, 80);
  }
  return "local";
}

export async function POST(req: Request) {
  try {
    const raw = await req.json();
    const { username, password } = loginSchema.parse(raw);

    const clientIp = getNormalizedClientIp(req);
    const rateLimitKeys = [
      `ip:${clientIp}`,
      `user:${username.trim().toLowerCase().slice(0, 64)}`,
    ];

    const rateCheck = await AuthService.checkLoginRateLimit(rateLimitKeys);
    if (rateCheck.blocked) {
      return NextResponse.json(
        {
          error:
            "Demasiados intentos fallidos. Espera unos minutos antes de reintentar.",
        },
        {
          status: 429,
          headers: {
            ...NO_STORE_HEADERS,
            "Retry-After": String(rateCheck.retryAfterSeconds),
          },
        }
      );
    }

    const user = await AuthService.authenticateUser(username, password);
    if (!user) {
      await AuthService.recordLoginAttempt(rateLimitKeys, false);
      return NextResponse.json(
        { error: "Usuario o contrasena incorrectos." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    await AuthService.recordLoginAttempt(rateLimitKeys, true);
    await setSessionCookie(user);
    return NextResponse.json(
      {
        ok: true,
        user: {
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          role: user.role,
        },
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const { status, message } = formatApiError(err, "Error al iniciar sesion.");
    return NextResponse.json(
      { error: message },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}
