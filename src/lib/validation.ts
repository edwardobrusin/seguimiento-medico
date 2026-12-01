import { z } from "zod";

function preprocessEmptyToNull(val: unknown): unknown {
  if (val === "" || val === null || val === undefined) {
    return null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed === "" ? null : trimmed;
  }
  return val;
}

function preprocessNumericInput(val: unknown): unknown {
  if (val === "" || val === null || val === undefined) {
    return null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : val;
  }
  return val;
}

/**
 * Accepts numbers, numeric strings, null, undefined, or empty string "" (converted to null).
 */
export function optionalNullableNumber(schema: z.ZodNumber) {
  return z.preprocess(preprocessNumericInput, schema.nullable().optional());
}

/**
 * Accepts nullable UUID strings and treats empty string "" as null.
 */
export function optionalNullableUuid() {
  return z.preprocess(
    preprocessEmptyToNull,
    z.string().uuid().nullable().optional()
  );
}

/**
 * Accepts nullable YYYY-MM-DD date strings and treats empty string "" as null.
 */
export function optionalNullableDateStr() {
  return z.preprocess(
    preprocessEmptyToNull,
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional()
  );
}

/**
 * Accepts nullable strings and treats empty string "" as null.
 */
export function optionalNullableString(maxLen?: number) {
  const base = maxLen !== undefined ? z.string().max(maxLen) : z.string();
  return z.preprocess(preprocessEmptyToNull, base.nullable().optional());
}

/**
 * Treats empty/whitespace-only string "" as undefined (for optional fields like password update).
 */
export function optionalNonEmptyString(schema: z.ZodString) {
  return z.preprocess((val) => {
    if (val === null || val === undefined) return undefined;
    if (typeof val === "string" && val.trim() === "") return undefined;
    return val;
  }, schema.optional());
}
