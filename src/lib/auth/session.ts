import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { query, type DbExecutor } from "@/lib/db/client";
import type { UserRole } from "@/lib/types/clinical";

export const SESSION_COOKIE_NAME = "clinical_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 dias

export interface AuthSession {
  uid: string;
  username: string;
  displayName: string;
  role: UserRole;
  sv: number;
  exp: number;
}

export class AuthError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
}

function getSessionSecret(): string {
  const configured = process.env.AUTH_SESSION_SECRET?.trim();

  if (isProductionRuntime()) {
    if (!configured || configured.length < 32) {
      throw new Error(
        "CONFIG_ERROR: AUTH_SESSION_SECRET es obligatoria (>= 32 caracteres) en produccion para firmar sesiones."
      );
    }
    return configured;
  }

  if (configured) {
    return configured;
  }

  return "clinical-local-dev-session-secret";
}

function signPayload(payloadB64: string): string {
  return createHmac("sha256", getSessionSecret())
    .update(payloadB64)
    .digest("base64url");
}

export function createSessionToken(user: {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  sessionVersion?: number;
}): string {
  const payload: AuthSession = {
    uid: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    sv: user.sessionVersion ?? 1,
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  };
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signPayload(b64);
  return `${b64}.${sig}`;
}

export function verifySessionToken(
  token: string | null | undefined
): AuthSession | null {
  if (!token || typeof token !== "string") return null;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return null;

  const b64 = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!b64 || !sig) return null;

  try {
    const expectedSig = signPayload(b64);
    const a = Buffer.from(sig, "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return null;
    }
    const parsed = JSON.parse(
      Buffer.from(b64, "base64url").toString("utf8")
    ) as AuthSession;
    if (
      !parsed ||
      typeof parsed.uid !== "string" ||
      typeof parsed.username !== "string" ||
      typeof parsed.displayName !== "string" ||
      (parsed.role !== "ADMIN" && parsed.role !== "PATIENT") ||
      typeof parsed.sv !== "number" ||
      !Number.isInteger(parsed.sv) ||
      parsed.sv < 1 ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp)
    ) {
      return null;
    }
    if (parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function validateSessionAgainstDb(
  parsed: AuthSession,
  executor: Pick<DbExecutor, "query"> = { query }
): Promise<AuthSession | null> {
  const res = await executor.query<{
    id: string;
    username: string;
    display_name: string;
    role: UserRole;
    is_active: boolean;
    session_version: number;
  }>(
    `SELECT id, username, display_name, role, is_active, session_version
     FROM auth_users
     WHERE id = $1::uuid
     LIMIT 1`,
    [parsed.uid]
  );
  const row = res.rows[0];
  if (!row || !row.is_active || Number(row.session_version) !== parsed.sv) {
    return null;
  }
  return {
    ...parsed,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    sv: Number(row.session_version),
  };
}

export async function setSessionCookie(user: {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  sessionVersion?: number;
}): Promise<void> {
  const token = createSessionToken(user);
  const store = await cookies();
  store.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: isProductionRuntime(),
    maxAge: SESSION_TTL_SECONDS,
  });
}

export async function clearSessionCookie(): Promise<void> {
  const store = await cookies();
  store.set(SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: isProductionRuntime(),
    maxAge: 0,
  });
}

export async function getServerSession(): Promise<AuthSession | null> {
  try {
    const store = await cookies();
    const raw = store.get(SESSION_COOKIE_NAME)?.value;
    const parsed = verifySessionToken(raw);
    if (!parsed) return null;
    return await validateSessionAgainstDb(parsed);
  } catch {
    return null;
  }
}

export async function requireSession(): Promise<AuthSession> {
  const session = await getServerSession();
  if (!session) {
    throw new AuthError(401, "Sesion requerida. Inicia sesion para continuar.");
  }
  return session;
}

export async function requireAdmin(): Promise<AuthSession> {
  const session = await requireSession();
  if (session.role !== "ADMIN") {
    throw new AuthError(
      403,
      "No cuentas con autorizacion para realizar esta operacion."
    );
  }
  return session;
}

export function getActorLabel(session: AuthSession): string {
  return `${session.displayName} (${
    session.role === "ADMIN" ? "Admin Web" : "Paciente Web"
  })`;
}
