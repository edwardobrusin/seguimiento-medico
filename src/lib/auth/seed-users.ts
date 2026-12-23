import type { DbExecutor } from "@/lib/db/client";
import { hashPassword } from "./password";

function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
}

export async function ensureDefaultAuthUsers(db: DbExecutor): Promise<void> {
  const isProd = isProductionRuntime();

  const adminCheck = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM auth_users WHERE role = 'ADMIN'`
  );
  if (Number(adminCheck.rows[0]?.count ?? "0") === 0) {
    const adminUser = process.env.AUTH_ADMIN_USERNAME?.trim() || "admin";
    const envAdminPass = process.env.AUTH_ADMIN_PASSWORD?.trim();
    if (isProd) {
      if (!envAdminPass || envAdminPass.length < 12) {
        throw new Error(
          "CONFIG_ERROR: AUTH_ADMIN_PASSWORD (>= 12 caracteres) es obligatoria en produccion cuando auth_users no tiene cuenta ADMIN."
        );
      }
    }
    const adminPass = envAdminPass || "AdminClinico2026!";
    await db.query(
      `INSERT INTO auth_users (username, display_name, role, password_hash, session_version, is_active)
       VALUES ($1, 'Administrador Familiar', 'ADMIN', $2, 1, TRUE)
       ON CONFLICT (username) DO NOTHING`,
      [adminUser, await hashPassword(adminPass)]
    );
  }

  const patientCheck = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM auth_users WHERE role = 'PATIENT'`
  );
  if (Number(patientCheck.rows[0]?.count ?? "0") === 0) {
    const patientUser = process.env.AUTH_PATIENT_USERNAME?.trim() || "papa";
    const envPatientPass = process.env.AUTH_PATIENT_PASSWORD?.trim();
    if (isProd) {
      if (!envPatientPass || envPatientPass.length < 12) {
        throw new Error(
          "CONFIG_ERROR: AUTH_PATIENT_PASSWORD (>= 12 caracteres) es obligatoria en produccion cuando auth_users no tiene cuenta PATIENT."
        );
      }
    }
    const patientPass = envPatientPass || "Salud2026";
    await db.query(
      `INSERT INTO auth_users (username, display_name, role, password_hash, session_version, is_active)
       VALUES ($1, 'Paciente (Papa)', 'PATIENT', $2, 1, TRUE)
       ON CONFLICT (username) DO NOTHING`,
      [patientUser, await hashPassword(patientPass)]
    );
  }
}
