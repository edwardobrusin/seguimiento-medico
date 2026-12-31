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

export function preprocessNumericInput(val: unknown): unknown {
  if (val === "" || val === null || val === undefined) {
    return null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return null;
    let normalized = trimmed.replace(/\s+/g, "").replace(/^\$/, "");
    if (normalized === "") return val;
    const hasComma = normalized.includes(",");
    const hasDot = normalized.includes(".");
    if (hasComma && hasDot) {
      normalized = normalized.replace(/,/g, "");
    } else if (hasComma && !hasDot) {
      const commaParts = normalized.split(",");
      if (commaParts.length === 2 && /^\d{1,2}$/.test(commaParts[1])) {
        normalized = `${commaParts[0]}.${commaParts[1]}`;
      }
    }
    const parsed = Number(normalized);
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
 * Accepts nullable strings with an upper length guard and treats empty string "" as null.
 */
export function optionalNullableString(maxLen = 4000) {
  return z.preprocess(
    preprocessEmptyToNull,
    z.string().max(maxLen).nullable().optional()
  );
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

const telegramChatSchema = z.object({
  id: z.union([z.number(), z.string()]),
  type: z.string().optional(),
});

const telegramUserSchema = z.object({
  id: z.union([z.number(), z.string()]),
  first_name: z.string().optional(),
  username: z.string().optional(),
});

const telegramMessageSchema = z.object({
  message_id: z.number().optional(),
  from: telegramUserSchema.optional(),
  chat: telegramChatSchema,
  text: z.string().optional(),
  caption: z.string().optional(),
  forward_date: z.number().optional(),
  forward_origin: z.unknown().optional(),
  reply_to_message: z
    .object({
      message_id: z.number().optional(),
      text: z.string().optional(),
    })
    .passthrough()
    .optional(),
});

export const telegramWebhookSchema = z
  .object({
    update_id: z.number().optional(),
    message: telegramMessageSchema.optional(),
    edited_message: telegramMessageSchema.optional(),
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
