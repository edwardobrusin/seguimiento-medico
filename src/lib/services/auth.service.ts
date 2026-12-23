import { DomainError } from "@/lib/api-error";
import { query, withTransaction } from "@/lib/db/client";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import type { AuthUserPublic, UserRole } from "@/lib/types/clinical";
import { GovernanceAuditService } from "./governance-audit.service";

interface AuthUserRow {
  id: string;
  username: string;
  display_name: string;
  role: UserRole;
  password_hash: string;
  session_version: number;
  is_active: boolean;
  updated_at: string;
}

const LOGIN_RATE_LIMIT_MAX_FAILS = 5;
const LOGIN_RATE_LIMIT_WINDOW_MINS = 15;
const DUMMY_SCRYPT_HASH = `scrypt$${"0".repeat(32)}$${"0".repeat(128)}`;

export class AuthService {
  static async checkLoginRateLimit(
    keys: string[]
  ): Promise<{ blocked: boolean; retryAfterSeconds: number }> {
    const cleanKeys = Array.from(
      new Set(keys.map((k) => k.trim()).filter(Boolean))
    );
    if (cleanKeys.length === 0) {
      return { blocked: false, retryAfterSeconds: 0 };
    }

    await query(
      `DELETE FROM auth_login_attempts
       WHERE attempted_at < NOW() - INTERVAL '24 hours'`
    ).catch(() => {});

    const res = await query<{
      attempt_key: string;
      fail_count: number;
      oldest_at: string;
    }>(
      `SELECT attempt_key,
              COUNT(*)::int AS fail_count,
              MIN(attempted_at)::text AS oldest_at
       FROM auth_login_attempts
       WHERE attempt_key = ANY($1::text[])
         AND succeeded = FALSE
         AND attempted_at >= NOW() - INTERVAL '15 minutes'
       GROUP BY attempt_key`,
      [cleanKeys]
    );

    let maxRetry = 0;
    for (const row of res.rows) {
      if (Number(row.fail_count) >= LOGIN_RATE_LIMIT_MAX_FAILS) {
        const oldestMs = new Date(row.oldest_at).getTime();
        const unlockAtMs = oldestMs + LOGIN_RATE_LIMIT_WINDOW_MINS * 60_000;
        const retrySecs = Math.max(
          1,
          Math.ceil((unlockAtMs - Date.now()) / 1000)
        );
        if (retrySecs > maxRetry) {
          maxRetry = retrySecs;
        }
      }
    }

    return {
      blocked: maxRetry > 0,
      retryAfterSeconds: maxRetry,
    };
  }

  static async recordLoginAttempt(
    keys: string[],
    succeeded: boolean
  ): Promise<void> {
    const cleanKeys = Array.from(
      new Set(keys.map((k) => k.trim()).filter(Boolean))
    );
    if (cleanKeys.length === 0) return;

    if (succeeded) {
      await query(
        `DELETE FROM auth_login_attempts
         WHERE attempt_key = ANY($1::text[])
           AND succeeded = FALSE`,
        [cleanKeys]
      );
      return;
    }

    for (const key of cleanKeys) {
      await query(
        `INSERT INTO auth_login_attempts (attempt_key, succeeded)
         VALUES ($1, FALSE)`,
        [key]
      );
    }
  }

  static async authenticateUser(
    username: string,
    password: string
  ): Promise<{
    id: string;
    username: string;
    displayName: string;
    role: UserRole;
    sessionVersion: number;
  } | null> {
    const cleanUser = username.trim();
    if (!cleanUser || !password) return null;

    const res = await query<AuthUserRow>(
      `SELECT id, username, display_name, role, password_hash, session_version, is_active, updated_at::text
       FROM auth_users
       WHERE LOWER(username) = LOWER($1)
         AND is_active = TRUE
       LIMIT 1`,
      [cleanUser]
    );
    const user = res.rows[0];
    if (!user) {
      await verifyPassword(password, DUMMY_SCRYPT_HASH);
      return null;
    }
    if (!(await verifyPassword(password, user.password_hash))) return null;

    return {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      role: user.role,
      sessionVersion: Number(user.session_version ?? 1),
    };
  }

  static async listAuthUsers(): Promise<AuthUserPublic[]> {
    const res = await query<AuthUserPublic>(
      `SELECT id, username, display_name, role, is_active, updated_at
       FROM auth_users
       ORDER BY CASE WHEN role = 'ADMIN' THEN 0 ELSE 1 END, username ASC`
    );
    return res.rows;
  }

  static async updateAuthUser(
    userId: string,
    updates: {
      username?: string;
      display_name?: string;
      new_password?: string;
    },
    actor = "Admin Web"
  ): Promise<AuthUserPublic & { session_version: number }> {
    return withTransaction(async (tx) => {
      const prevRes = await tx.query<AuthUserRow>(
        `SELECT * FROM auth_users WHERE id = $1::uuid LIMIT 1`,
        [userId]
      );
      const prev = prevRes.rows[0];
      if (!prev) {
        throw new DomainError("Cuenta de acceso no encontrada.", 404);
      }

      const nextUsername = updates.username?.trim() || prev.username;
      const nextDisplayName = updates.display_name?.trim() || prev.display_name;
      const hasNewPassword = Boolean(
        updates.new_password && updates.new_password.length > 0
      );

      if (nextUsername.length < 3) {
        throw new DomainError(
          "El nombre de usuario debe tener al menos 3 caracteres."
        );
      }
      if (updates.new_password && updates.new_password.length < 10) {
        throw new DomainError(
          "La nueva contrasena debe tener al menos 10 caracteres."
        );
      }

      const conflictRes = await tx.query<{ id: string }>(
        `SELECT id FROM auth_users
         WHERE LOWER(username) = LOWER($1) AND id != $2::uuid LIMIT 1`,
        [nextUsername, userId]
      );
      if (conflictRes.rows.length > 0) {
        throw new DomainError(`El usuario "${nextUsername}" ya esta en uso.`);
      }

      const nextHash = hasNewPassword
        ? await hashPassword(updates.new_password!)
        : prev.password_hash;
      const bumpSessionVersion =
        hasNewPassword || nextUsername !== prev.username ? 1 : 0;

      const res = await tx.query<AuthUserPublic & { session_version: number }>(
        `UPDATE auth_users
         SET username = $2,
             display_name = $3,
             password_hash = $4,
             session_version = session_version + $5,
             updated_at = NOW()
         WHERE id = $1::uuid
         RETURNING id, username, display_name, role, is_active, session_version, updated_at`,
        [userId, nextUsername, nextDisplayName, nextHash, bumpSessionVersion]
      );

      const updated = res.rows[0];
      await GovernanceAuditService.log(
        {
          entity_type: "AUTH_USER",
          entity_id: updated.id,
          entity_label: `${updated.username} (${updated.role})`,
          action: "UPDATE",
          actor,
          summary: `Credenciales actualizadas para "${updated.display_name}" (${updated.username})${
            hasNewPassword ? " incluyendo cambio de contrasena." : "."
          }`,
        },
        tx
      );

      return updated;
    });
  }
}
