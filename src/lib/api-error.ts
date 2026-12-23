import { ZodError } from "zod";
import { AuthError } from "./auth/session";

export class DomainError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "DomainError";
    this.status = status;
  }
}

export function formatApiError(
  err: unknown,
  fallback = "Error al procesar la solicitud."
): { status: number; message: string } {
  if (err instanceof AuthError) {
    return { status: err.status, message: err.message };
  }

  if (err instanceof DomainError) {
    return { status: err.status, message: err.message };
  }

  if (err instanceof ZodError) {
    const first = err.issues[0];
    const pathLabel = first?.path?.length ? `${first.path.join(".")}: ` : "";
    return {
      status: 400,
      message: first
        ? `Datos invalidos (${pathLabel}${first.message}). Verifica los campos e intenta de nuevo.`
        : "Datos invalidos en el formulario.",
    };
  }

  return { status: 500, message: fallback };
}
