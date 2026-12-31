import { createHash, timingSafeEqual } from "node:crypto";
import { DomainError } from "@/lib/api-error";
import { query, withTransaction, type DbExecutor } from "@/lib/db/client";
import { safeRevalidateHome } from "@/lib/vercel-cache";
import {
  EVENT_CATEGORY_TAG,
  INTAKE_RULE_LABEL,
  PRIORITY_TAG,
  TASK_STATUS_TAG,
} from "@/lib/clinical-labels";
import { escapeHtml, getClinicalDateParts } from "@/lib/utils";
import type {
  AlertMonitoringSettings,
  AlertStage,
  AlertStatus,
  EventCategory,
  IntakeConstraint,
  IntakeStatus,
  TaskStatus,
  TelegramRecipient,
} from "@/lib/types/clinical";
import { GovernanceAuditService } from "./governance-audit.service";

export const PATIENT_PERSISTENT_KEYBOARD = {
  keyboard: [
    [{ text: "Tomas de hoy" }, { text: "Registrar peso" }],
    [{ text: "Registrar restock" }, { text: "Próximas citas" }],
    [{ text: "Estado de inventario" }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

export const ADMIN_PERSISTENT_KEYBOARD = {
  keyboard: [
    [{ text: "Estado general" }, { text: "Reporte semanal" }],
    [{ text: "Próximas citas" }, { text: "Cambios recientes" }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

export const WEIGHT_PROMPT_TEXT =
  "Escribe tu peso de hoy en kilogramos (por ejemplo: 74.5).";

export const WEIGHT_INVALID_TEXT =
  "No pude leer ese número. Toca Registrar peso o escribe /peso seguido de tu peso (por ejemplo: /peso 74.5).";

export const WEIGHT_FORCE_REPLY_MARKUP: ForceReplyMarkup = {
  force_reply: true,
  input_field_placeholder: "Ej. 74.5",
  selective: true,
};

function stripAccents(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function normalizeTelegramButtonText(text: string): string {
  return stripAccents(text)
    .replace(/[\[\]]/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const PRESENTATION_INFLECTIONS: Record<string, [string, string]> = {
  tableta: ["tableta", "tabletas"],
  tabletas: ["tableta", "tabletas"],
  comprimido: ["comprimido", "comprimidos"],
  comprimidos: ["comprimido", "comprimidos"],
  capsula: ["cápsula", "cápsulas"],
  capsulas: ["cápsula", "cápsulas"],
  unidad: ["unidad", "unidades"],
  unidades: ["unidad", "unidades"],
  gota: ["gota", "gotas"],
  gotas: ["gota", "gotas"],
  ampolleta: ["ampolleta", "ampolletas"],
  ampolletas: ["ampolleta", "ampolletas"],
  inyeccion: ["inyección", "inyecciones"],
  inyecciones: ["inyección", "inyecciones"],
  sobre: ["sobre", "sobres"],
  sobres: ["sobre", "sobres"],
  gragea: ["gragea", "grageas"],
  grageas: ["gragea", "grageas"],
  pastilla: ["pastilla", "pastillas"],
  pastillas: ["pastilla", "pastillas"],
  dosis: ["dosis", "dosis"],
  parche: ["parche", "parches"],
  parches: ["parche", "parches"],
  cucharada: ["cucharada", "cucharadas"],
  cucharadas: ["cucharada", "cucharadas"],
  ml: ["ml", "ml"],
  mg: ["mg", "mg"],
  g: ["g", "g"],
  ui: ["UI", "UI"],
};

export function formatHumanDose(
  quantity: number,
  presentation: string
): string {
  const num = Number(quantity);
  const qtyText = Number.isFinite(num)
    ? String(Number(num.toFixed(2)))
    : String(quantity);
  const rawPres = presentation.trim();
  const key = stripAccents(rawPres).toLowerCase();
  const pair = PRESENTATION_INFLECTIONS[key];
  if (pair) {
    return `${qtyText} ${num === 1 ? pair[0] : pair[1]}`;
  }
  return rawPres ? `${qtyText} ${rawPres}` : qtyText;
}

export function formatIntakeRuleSuffix(
  rule: IntakeConstraint | string | null | undefined
): string {
  if (!rule) return "";
  const raw = String(rule).trim();
  if (!raw) return "";
  const key = stripAccents(raw).toLowerCase().replace(/\s+/g, " ");
  if (key === "none" || key === "sin restriccion") {
    return "";
  }
  if (key === "fasting" || key === "en ayunas") {
    return " (en ayunas)";
  }
  if (key === "with_food" || key === "con alimentos") {
    return " (con alimentos)";
  }
  if (key === "separate_from_others" || key === "separado de otros") {
    return " (separado de otros)";
  }
  if (key === "antes de dormir") {
    return " (antes de dormir)";
  }
  if (key === "despues de comer") {
    return " (después de comer)";
  }
  return ` (${raw.toLowerCase()})`;
}

export function parseWeightInput(rawText: string): number | null {
  const cleaned = rawText
    .trim()
    .replace(/^\/peso(?:@[a-zA-Z0-9_]+)?\s*/i, "")
    .replace(/\s*(?:kilogramos|kilogramo|kilos|kilo|kg)\.?\s*$/i, "")
    .replace(/,/g, ".")
    .trim();

  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
    return null;
  }

  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 500) {
    return null;
  }
  return Number(parsed.toFixed(2));
}

function isWeightPromptReply(replyText: string | undefined): boolean {
  if (!replyText) return false;
  const normalized = stripAccents(replyText).toLowerCase();
  return (
    normalized.includes("peso de hoy en kilogramos") ||
    normalized.includes("peso en kilogramos")
  );
}

const ADMIN_TELEGRAM_ROLES = new Set([
  "ADMIN",
  "PRIMARY_CAREGIVER",
  "FAMILY_MEMBER",
  "CAREGIVER",
]);

export function isPatientTelegramRole(role: string | null | undefined): boolean {
  return (role ?? "").trim().toUpperCase() === "PATIENT";
}

export function isAdminTelegramRole(role: string | null | undefined): boolean {
  return ADMIN_TELEGRAM_ROLES.has((role ?? "").trim().toUpperCase());
}

export interface TelegramUpdatePayload {
  update_id?: number;
  message?: {
    message_id?: number;
    from?: {
      id: number | string;
      first_name?: string;
      username?: string;
    };
    chat: {
      id: number | string;
      type?: string;
    };
    text?: string;
    reply_to_message?: {
      message_id?: number;
      text?: string;
    };
  };
  callback_query?: {
    id: string;
    from: {
      id: number | string;
      first_name?: string;
      username?: string;
    };
    message?: {
      message_id: number;
      chat: {
        id: number | string;
        type?: string;
      };
      text?: string;
    };
    data?: string;
  };
}

export interface UpsertRecipientInput {
  full_name: string;
  role?: string;
  telegram_chat_id: string;
  receive_med_reminders?: boolean;
  receive_restock_alerts?: boolean;
  receive_event_reminders?: boolean;
  receive_topic_reminders?: boolean;
  receive_missed_block_alerts?: boolean;
  receive_weekly_report?: boolean;
  receive_change_alerts?: boolean;
  is_active?: boolean;
}

export type RecipientToggleField =
  | "receive_med_reminders"
  | "receive_restock_alerts"
  | "receive_event_reminders"
  | "receive_topic_reminders"
  | "receive_missed_block_alerts"
  | "receive_weekly_report"
  | "receive_change_alerts"
  | "is_active";

export type UpdateMonitoringSettingsInput = {
  timezone: string;
  missed_block_grace_mins: number;
  missed_block_alerts_enabled: boolean;
  weekly_report_enabled: boolean;
  weekly_report_day: number;
  weekly_report_hour: number;
  notify_admin_on_patient_change: boolean;
};

type QueryExecutor = Pick<DbExecutor, "query">;

type QueuedNotificationRow = {
  id: string;
  source_type: string;
  source_id: string;
  stage: AlertStage;
  trigger_at: string;
  trigger_date_local: string;
  status: AlertStatus;
  title: string;
  message: string;
  callback_action_payload: string | null;
  telegram_message_ids: unknown;
  idempotency_key: string;
  retry_count: number;
};

type TelegramRecipientRow = TelegramRecipient & Record<string, unknown>;

interface DeliveredMessageRef {
  chat_id: string;
  message_id: number;
  simulated?: boolean;
}

interface InlineKeyboardMarkup {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

interface ForceReplyMarkup {
  force_reply: true;
  input_field_placeholder?: string;
  selective?: boolean;
}

type TelegramReplyMarkup =
  | InlineKeyboardMarkup
  | ForceReplyMarkup
  | typeof PATIENT_PERSISTENT_KEYBOARD
  | typeof ADMIN_PERSISTENT_KEYBOARD;

interface ClusterStateItem {
  name: string;
  quantity: number;
  presentation: string;
  intake_rule: IntakeConstraint;
  dose: string;
  ruleLabel: string;
  status: IntakeStatus;
}

interface ClusterPendingItem {
  intake_log_id: string;
  medication_name: string;
}

interface ClusterStateSummary {
  label: string;
  timeHHMM: string;
  anchorTime: string;
  items: ClusterStateItem[];
  pendingItems: ClusterPendingItem[];
  takenCount: number;
  totalCount: number;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DATE_STR_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const WEEKLY_REPORT_SOURCE_UUID = "00000000-0000-0000-0000-000000000001";
const WEIGHT_REMINDER_SOURCE_UUID = "00000000-0000-0000-0000-000000000002";

const DEFAULT_MONITORING_SETTINGS: AlertMonitoringSettings = {
  id: 1,
  timezone: "America/Mexico_City",
  missed_block_grace_mins: 60,
  missed_block_alerts_enabled: true,
  weekly_report_enabled: true,
  weekly_report_day: 0,
  weekly_report_hour: 20,
  notify_admin_on_patient_change: true,
  updated_at: new Date().toISOString(),
};

const TOGGLEABLE_COLUMNS: Record<RecipientToggleField, string> = {
  receive_med_reminders: "receive_med_reminders",
  receive_restock_alerts: "receive_restock_alerts",
  receive_event_reminders: "receive_event_reminders",
  receive_topic_reminders: "receive_topic_reminders",
  receive_missed_block_alerts: "receive_missed_block_alerts",
  receive_weekly_report: "receive_weekly_report",
  receive_change_alerts: "receive_change_alerts",
  is_active: "is_active",
};

function timingSafeEqualStrings(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

function clampTelegramHtml(html: string, maxLen = 4096): string {
  if (html.length <= maxLen) return html;
  const suffix = "\n<code>[...mensaje truncado]</code>";
  const limit = Math.max(0, maxLen - suffix.length);
  let cut = html.slice(0, limit);
  cut = cut.replace(/<[^>]*$/, "").replace(/&[a-zA-Z0-9#]*$/, "");

  const stack: string[] = [];
  const tagRe = /<(\/?)(b|code)>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(cut)) !== null) {
    const isClose = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (!isClose) {
      stack.push(tag);
    } else {
      const idx = stack.lastIndexOf(tag);
      if (idx !== -1) {
        stack.splice(idx, 1);
      }
    }
  }
  const closers = stack
    .reverse()
    .map((t) => `</${t}>`)
    .join("");
  const maxBodyLen = Math.max(0, maxLen - closers.length - suffix.length);
  if (cut.length > maxBodyLen) {
    cut = cut
      .slice(0, maxBodyLen)
      .replace(/<[^>]*$/, "")
      .replace(/&[a-zA-Z0-9#]*$/, "");
  }
  return `${cut}${closers}${suffix}`;
}

function truncateCallbackData(raw: string, maxBytes = 64): string {
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) {
    return raw;
  }
  let out = "";
  for (const ch of raw) {
    if (Buffer.byteLength(out + ch, "utf8") > maxBytes) {
      break;
    }
    out += ch;
  }
  return out;
}

function formatLocalHHMM(date = new Date()): string {
  const parts = getClinicalDateParts("America/Mexico_City", date);
  return `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
}

function getBotToken(): string | null {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  return token ? token : null;
}

function normalizeHttpOrigin(raw: string): string {
  if (/^https?:\/\//i.test(raw)) {
    return raw;
  }
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(raw)) {
    throw new DomainError(
      "URL base invalida: solo se permiten protocolos http:// o https://."
    );
  }
  return `https://${raw}`;
}

export function recipientMatchesSourceType(
  recipient: TelegramRecipient,
  sourceType: string
): boolean {
  const isAdmin = isAdminTelegramRole(recipient.role);
  switch (sourceType) {
    case "MEDICATION_INTAKE":
      return Boolean(recipient.receive_med_reminders);
    case "RESTOCK_ALERT":
      return isAdmin && Boolean(recipient.receive_restock_alerts);
    case "CLINICAL_EVENT":
      return Boolean(recipient.receive_event_reminders);
    case "FOLLOW_UP_DEADLINE":
      return isAdmin && Boolean(recipient.receive_topic_reminders);
    case "MISSED_INTAKE_ALERT":
      return isAdmin && Boolean(recipient.receive_missed_block_alerts);
    case "WEEKLY_REPORT":
      return isAdmin && Boolean(recipient.receive_weekly_report);
    case "PATIENT_CHANGE_ALERT":
      return isAdmin && Boolean(recipient.receive_change_alerts);
    case "WEIGHT_REMINDER":
      return recipient.role === "PATIENT" && recipient.receive_med_reminders;
    default:
      return isAdmin;
  }
}

function parseDeliveredMessageRefs(raw: unknown): DeliveredMessageRef[] {
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const refs: DeliveredMessageRef[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const chatId =
      rec.chat_id !== undefined && rec.chat_id !== null
        ? String(rec.chat_id)
        : "";
    const messageId =
      typeof rec.message_id === "number"
        ? rec.message_id
        : Number(rec.message_id);
    if (chatId && Number.isFinite(messageId)) {
      refs.push({
        chat_id: chatId,
        message_id: messageId,
        ...(rec.simulated === true ? { simulated: true } : {}),
      });
    }
  }
  return refs;
}

function mergeDeliveredMessageRefs(
  existing: DeliveredMessageRef[],
  additions: DeliveredMessageRef[]
): DeliveredMessageRef[] {
  const byKey = new Map<string, DeliveredMessageRef>();
  for (const ref of existing) {
    byKey.set(`${ref.chat_id}:${ref.message_id}`, ref);
  }
  for (const ref of additions) {
    byKey.set(`${ref.chat_id}:${ref.message_id}`, ref);
  }
  return Array.from(byKey.values());
}

function redactTelegramToken(text: string): string {
  return text
    .replace(/\/bot[^/\s]+/gi, "/bot[REDACTED]")
    .replace(/\bbot\d+:[A-Za-z0-9_-]+/gi, "bot[REDACTED]");
}

async function callTelegramApi<T = unknown>(
  token: string,
  method: string,
  payload?: Record<string, unknown>
): Promise<{ ok: boolean; result?: T; description?: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(4000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: T;
      description?: string;
    };
    if (!res.ok || !data.ok) {
      throw new Error(
        redactTelegramToken(
          data.description || `Telegram API error HTTP ${res.status}`
        )
      );
    }
    return { ok: true, result: data.result };
  } catch (err) {
    const detail =
      err instanceof Error
        ? redactTelegramToken(err.message)
        : "Error de comunicacion con Telegram API";
    throw new Error(detail);
  }
}

async function sendTelegramMessageSafe(
  botToken: string | null,
  chatId: string | number,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
  simOffset = 0
): Promise<DeliveredMessageRef | null> {
  if (!botToken) {
    return {
      chat_id: String(chatId),
      message_id: Math.floor(Date.now() / 1000) + simOffset,
      simulated: true,
    };
  }
  try {
    const clampedText = clampTelegramHtml(text, 4096);
    const resp = await callTelegramApi<{ message_id: number }>(
      botToken,
      "sendMessage",
      {
        chat_id: chatId,
        text: clampedText,
        parse_mode: "HTML",
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }
    );
    if (resp.result?.message_id !== undefined) {
      return {
        chat_id: String(chatId),
        message_id: resp.result.message_id,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function editTelegramMessageSafe(
  botToken: string | null,
  chatId: string | number,
  messageId: number,
  text: string,
  replyMarkup?: InlineKeyboardMarkup
): Promise<void> {
  if (!botToken) return;
  try {
    const clampedText = clampTelegramHtml(text, 4096);
    await callTelegramApi(botToken, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: clampedText,
      parse_mode: "HTML",
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch {
    // Mantener exito si Telegram rechaza edicion (mensaje sin cambios o simulado)
  }
}

export class TelegramNotificationService {
  static async getMonitoringSettings(
    executor: QueryExecutor = { query }
  ): Promise<AlertMonitoringSettings> {
    const res = await executor.query<AlertMonitoringSettings>(
      `SELECT id, timezone, missed_block_grace_mins, missed_block_alerts_enabled,
              weekly_report_enabled, weekly_report_day, weekly_report_hour,
              notify_admin_on_patient_change, updated_at
       FROM alert_monitoring_settings
       WHERE id = 1
       LIMIT 1`
    );
    return res.rows[0] ?? DEFAULT_MONITORING_SETTINGS;
  }

  static async updateMonitoringSettings(
    input: UpdateMonitoringSettingsInput,
    actor = "Admin Web"
  ): Promise<AlertMonitoringSettings> {
    const res = await query<AlertMonitoringSettings>(
      `INSERT INTO alert_monitoring_settings (
         id, timezone, missed_block_grace_mins, missed_block_alerts_enabled,
         weekly_report_enabled, weekly_report_day, weekly_report_hour,
         notify_admin_on_patient_change, updated_at
       ) VALUES (
         1, $1, $2, $3, $4, $5, $6, $7, NOW()
       )
       ON CONFLICT (id) DO UPDATE SET
         timezone = EXCLUDED.timezone,
         missed_block_grace_mins = EXCLUDED.missed_block_grace_mins,
         missed_block_alerts_enabled = EXCLUDED.missed_block_alerts_enabled,
         weekly_report_enabled = EXCLUDED.weekly_report_enabled,
         weekly_report_day = EXCLUDED.weekly_report_day,
         weekly_report_hour = EXCLUDED.weekly_report_hour,
         notify_admin_on_patient_change = EXCLUDED.notify_admin_on_patient_change,
         updated_at = NOW()
       RETURNING *`,
      [
        input.timezone.trim() || "America/Mexico_City",
        input.missed_block_grace_mins,
        input.missed_block_alerts_enabled,
        input.weekly_report_enabled,
        input.weekly_report_day,
        input.weekly_report_hour,
        input.notify_admin_on_patient_change,
      ]
    );
    const updated = res.rows[0];
    await GovernanceAuditService.log({
      entity_type: "TELEGRAM_MONITORING",
      entity_id: "1",
      entity_label: "Monitoreo Admin Telegram",
      action: "SETTINGS_UPDATE",
      actor,
      summary: `Monitoreo actualizado: tolerancia bloque atrasado ${updated.missed_block_grace_mins} min, reporte semanal dia ${updated.weekly_report_day} a las ${updated.weekly_report_hour}:00.`,
    });
    return updated;
  }

  static formatClusterMedicationHtml(
    label: string,
    timeHHMM: string,
    items: Array<{ name: string; dose: string; ruleLabel: string }>,
    statusLabel?: string
  ): string {
    const isSingle =
      items.length === 1 &&
      /individual|dedicado/i.test(label);
    const heading = isSingle
      ? `Medicamento de las ${escapeHtml(timeHHMM)}`
      : `Medicamentos de las ${escapeHtml(timeHHMM)}`;
    const itemLines = items.map((item) => {
      const ruleSuffix = formatIntakeRuleSuffix(item.ruleLabel);
      return `- ${escapeHtml(item.name)}: ${escapeHtml(item.dose)}${escapeHtml(ruleSuffix)}`;
    });
    const parts = [`<b>${heading}</b>`, "", ...itemLines];
    const cleanFooter = (statusLabel ?? "").trim();
    if (
      cleanFooter &&
      !/^pendiente/i.test(stripAccents(cleanFooter))
    ) {
      parts.push("", escapeHtml(cleanFooter));
    }
    return parts.join("\n");
  }

  static formatClusterStateHtml(
    label: string,
    timeHHMM: string,
    items: Array<{ name: string; dose: string; ruleLabel: string; status: string }>,
    footerStatus?: string
  ): string {
    const isSingle =
      items.length === 1 &&
      /individual|dedicado/i.test(label);
    const heading = isSingle
      ? `Medicamento de las ${escapeHtml(timeHHMM)}`
      : `Medicamentos de las ${escapeHtml(timeHHMM)}`;
    const itemLines = items.map((item) => {
      const ruleSuffix = formatIntakeRuleSuffix(item.ruleLabel);
      const statusSuffix =
        item.status === "TAKEN"
          ? " (confirmado)"
          : item.status === "DELAYED"
          ? " (pospuesto)"
          : item.status === "SKIPPED"
          ? " (omitido)"
          : "";
      const showStatusTag =
        item.status !== "PENDING" &&
        !(/^confirmad/i.test((footerStatus ?? "").trim()) && !/parcial/i.test(footerStatus ?? ""));
      return `- ${escapeHtml(item.name)}: ${escapeHtml(item.dose)}${escapeHtml(ruleSuffix)}${showStatusTag ? statusSuffix : ""}`;
    });

    const parts = [`<b>${heading}</b>`, "", ...itemLines];
    const cleanFooter = (footerStatus ?? "").trim();
    if (
      cleanFooter &&
      !/^pendiente/i.test(stripAccents(cleanFooter))
    ) {
      parts.push("", escapeHtml(cleanFooter));
    }
    return parts.join("\n");
  }

  static buildClusterInlineKeyboard(
    notifId: string | null,
    clusterId: string,
    dateStr: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _pendingItems?: Array<{ intake_log_id: string; medication_name: string }>
  ): InlineKeyboardMarkup {
    const row: Array<{ text: string; callback_data: string }> = [
      {
        text: "Confirmar",
        callback_data: truncateCallbackData(
          `ack_cluster:${clusterId}:${dateStr}`
        ),
      },
    ];
    if (notifId) {
      row.push({
        text: "Posponer (15 min)",
        callback_data: truncateCallbackData(`snooze:${notifId}:15`),
      });
    }
    return { inline_keyboard: [row] };
  }

  static buildRestockInlineKeyboard(
    medId: string,
    unitsPerPackage: number
  ): InlineKeyboardMarkup {
    const pkg = Math.max(1, Math.round(unitsPerPackage || 30));
    return {
      inline_keyboard: [
        [
          {
            text: `+1 envase (+${pkg})`,
            callback_data: truncateCallbackData(`restock_add:${medId}:${pkg}`),
          },
          {
            text: `+2 envases (+${pkg * 2})`,
            callback_data: truncateCallbackData(
              `restock_add:${medId}:${pkg * 2}`
            ),
          },
        ],
        [
          {
            text: "+10 unidades",
            callback_data: truncateCallbackData(`restock_add:${medId}:10`),
          },
          {
            text: "+5 unidades",
            callback_data: truncateCallbackData(`restock_add:${medId}:5`),
          },
        ],
      ],
    };
  }

  static buildInlineKeyboard(notif: {
    id: string;
    source_type: string;
    callback_action_payload: string | null;
  }): InlineKeyboardMarkup {
    const ackCallback = truncateCallbackData(
      notif.callback_action_payload || `ack_notif:${notif.id}`
    );

    if (notif.source_type === "MEDICATION_INTAKE") {
      return {
        inline_keyboard: [
          [
            {
              text: "Confirmar",
              callback_data: ackCallback,
            },
            {
              text: "Posponer (15 min)",
              callback_data: truncateCallbackData(`snooze:${notif.id}:15`),
            },
          ],
        ],
      };
    }

    if (notif.source_type === "WEIGHT_REMINDER") {
      return {
        inline_keyboard: [
          [
            {
              text: "Registrar peso",
              callback_data: truncateCallbackData(`weight_prompt:${notif.id}`),
            },
          ],
        ],
      };
    }

    return {
      inline_keyboard: [
        [
          {
            text: "Entendido",
            callback_data: ackCallback,
          },
        ],
      ],
    };
  }

  private static async sendWeightPrompt(
    botToken: string | null,
    chatId: string | number,
    text: string = WEIGHT_PROMPT_TEXT,
    simOffset = 0
  ): Promise<{ text: string; replyMarkup: ForceReplyMarkup; ref: DeliveredMessageRef | null }> {
    const ref = await sendTelegramMessageSafe(
      botToken,
      chatId,
      text,
      WEIGHT_FORCE_REPLY_MARKUP,
      simOffset
    );
    return { text, replyMarkup: WEIGHT_FORCE_REPLY_MARKUP, ref };
  }

  private static async getClusterStateForDate(
    clusterId: string,
    dateStr: string,
    executor: QueryExecutor = { query }
  ): Promise<ClusterStateSummary | null> {
    const res = await executor.query<{
      intake_log_id: string;
      status: IntakeStatus;
      med_name: string;
      quantity_deducted: number;
      presentation: string;
      intake_rule: IntakeConstraint;
      cluster_label: string | null;
      anchor_time: string | null;
    }>(
      `SELECT
         il.id AS intake_log_id,
         il.status,
         m.name AS med_name,
         il.quantity_deducted::float8 AS quantity_deducted,
         m.presentation,
         m.intake_rule,
         ic.label AS cluster_label,
         ic.anchor_time::text AS anchor_time
       FROM intake_logs il
       JOIN medications m ON m.id = il.medication_id
       LEFT JOIN intake_clusters ic ON ic.id = il.cluster_id
       WHERE il.cluster_id = $1::uuid
         AND il.scheduled_date_local = $2::date
       ORDER BY m.name ASC`,
      [clusterId, dateStr]
    );

    if (res.rows.length === 0) {
      return null;
    }

    const first = res.rows[0];
    const anchorTime = first.anchor_time ?? "00:00:00";
    const timeHHMM = anchorTime.slice(0, 5);
    const label = first.cluster_label ?? "BLOQUE DE MEDICACION";

    const items: ClusterStateItem[] = [];
    const pendingItems: ClusterPendingItem[] = [];
    let takenCount = 0;

    for (const row of res.rows) {
      items.push({
        name: row.med_name,
        quantity: row.quantity_deducted,
        presentation: row.presentation,
        intake_rule: row.intake_rule,
        dose: formatHumanDose(row.quantity_deducted, row.presentation),
        ruleLabel: row.intake_rule,
        status: row.status,
      });
      if (row.status === "PENDING") {
        pendingItems.push({
          intake_log_id: row.intake_log_id,
          medication_name: row.med_name,
        });
      }
      if (row.status === "TAKEN") {
        takenCount += 1;
      }
    }

    return {
      label,
      timeHHMM,
      anchorTime,
      items,
      pendingItems,
      takenCount,
      totalCount: res.rows.length,
    };
  }

  /**
   * Detecta bloques horarios vencidos (+ grace_mins) que siguen PENDING hoy y encola alerta exclusiva para Administradores.
   */
  static async evaluateMissedBlockAlerts(
    now: Date = new Date(),
    options?: {
      graceOverrideMins?: number;
      preloadedSettings?: AlertMonitoringSettings;
    }
  ): Promise<{ queued: number }> {
    const settings =
      options?.preloadedSettings ?? (await this.getMonitoringSettings());
    if (!settings.missed_block_alerts_enabled && options?.graceOverrideMins === undefined) {
      return { queued: 0 };
    }

    const graceMins =
      options?.graceOverrideMins ?? settings.missed_block_grace_mins ?? 60;
    const tz = settings.timezone || "America/Mexico_City";
    const { dateStr, totalMinutes } = getClinicalDateParts(tz, now);

    const isCdmx = tz === "America/Mexico_City";
    const pendingRes = await query<{
      intake_log_id: string;
      cluster_id: string | null;
      cluster_label: string | null;
      anchor_time: string;
      med_name: string;
      dose: string;
    }>(
      `SELECT
         il.id AS intake_log_id,
         ic.id AS cluster_id,
         ic.label AS cluster_label,
         COALESCE(
           ic.anchor_time::text,
           ms.effective_clustered_time::text,
           (il.scheduled_for AT TIME ZONE $2)::time::text
         ) AS anchor_time,
         m.name AS med_name,
         (il.quantity_deducted::float8 || ' ' || m.presentation) AS dose
       FROM intake_logs il
       JOIN medications m ON m.id = il.medication_id
       LEFT JOIN intake_clusters ic ON ic.id = il.cluster_id AND ic.is_active = TRUE
       LEFT JOIN medication_schedules ms ON ms.id = il.schedule_id
       WHERE ${
         isCdmx
           ? "il.scheduled_date_local = $1::date"
           : "(il.scheduled_for AT TIME ZONE $2)::date = $1::date"
       }
         AND il.status = 'PENDING'
         AND m.is_active = TRUE
         AND (il.cluster_id IS NULL OR ic.id IS NOT NULL)
       ORDER BY anchor_time ASC, m.name ASC`,
      isCdmx ? [dateStr, tz] : [dateStr, tz]
    );

    const byCluster = new Map<
      string,
      { label: string; anchorTime: string; items: Array<{ name: string; dose: string }> }
    >();
    const unclusteredRows: Array<{
      intake_log_id: string;
      anchor_time: string;
      med_name: string;
      dose: string;
    }> = [];

    for (const r of pendingRes.rows) {
      if (r.cluster_id && r.cluster_label) {
        const existing = byCluster.get(r.cluster_id) ?? {
          label: r.cluster_label,
          anchorTime: r.anchor_time,
          items: [],
        };
        existing.items.push({ name: r.med_name, dose: r.dose });
        byCluster.set(r.cluster_id, existing);
      } else {
        unclusteredRows.push({
          intake_log_id: r.intake_log_id,
          anchor_time: r.anchor_time,
          med_name: r.med_name,
          dose: r.dose,
        });
      }
    }

    const sourceIds: string[] = [];
    const titles: string[] = [];
    const messages: string[] = [];
    const callbacks: string[] = [];
    const idempotencyKeys: string[] = [];

    for (const [clusterId, block] of byCluster.entries()) {
      const [hhStr, mmStr] = block.anchorTime.split(":");
      const anchorMinutes = Number(hhStr) * 60 + Number(mmStr || 0);
      if (totalMinutes < anchorMinutes + graceMins) {
        continue;
      }

      const hhmm = block.anchorTime.slice(0, 5);
      const itemLines = block.items
        .map((it, idx) => `${idx + 1}. <b>${escapeHtml(it.name)}</b> (${escapeHtml(it.dose)})`)
        .join("\n");

      const message = [
        `<b>[ALERTA ADMIN - BLOQUE NO MARCADO COMO TOMADO]</b>`,
        `No se marco como tomado el <b>${escapeHtml(block.label)}</b> (${hhmm}).`,
        `Tiempo transcurrido desde la hora ancla: &gt;= ${graceMins} minutos.`,
        "----------------------------------------",
        itemLines,
        "----------------------------------------",
        "Por favor verificar directamente con el paciente.",
      ].join("\n");

      sourceIds.push(clusterId);
      titles.push(`[NO MARCADO - ${hhmm}] ${block.label}`);
      messages.push(message);
      callbacks.push(truncateCallbackData(`ack_missed:${clusterId}:${dateStr}`));
      idempotencyKeys.push(`MISSED_CLUSTER_${clusterId}_${dateStr}`);
    }

    for (const row of unclusteredRows) {
      const [hhStr, mmStr] = row.anchor_time.split(":");
      const anchorMinutes = Number(hhStr) * 60 + Number(mmStr || 0);
      if (totalMinutes < anchorMinutes + graceMins) {
        continue;
      }

      const hhmm = row.anchor_time.slice(0, 5);
      const message = [
        `<b>[ALERTA ADMIN - TOMA INDIVIDUAL NO MARCADA]</b>`,
        `No se marco como tomada: <b>${escapeHtml(row.med_name)}</b> (${escapeHtml(row.dose)}) de las ${hhmm}.`,
        `Tiempo transcurrido desde la hora programada: &gt;= ${graceMins} minutos.`,
        "----------------------------------------",
        "Por favor verificar directamente con el paciente.",
      ].join("\n");

      sourceIds.push(row.intake_log_id);
      titles.push(`[NO MARCADA - ${hhmm}] ${row.med_name}`);
      messages.push(message);
      callbacks.push(truncateCallbackData(`ack_missed:${row.intake_log_id}`));
      idempotencyKeys.push(`MISSED_LOG_${row.intake_log_id}_${dateStr}`);
    }

    if (sourceIds.length === 0) {
      return { queued: 0 };
    }

    const insRes = await query<{ id: string }>(
      `INSERT INTO notification_queue (
         source_type, source_id, stage, trigger_at, status,
         title, message, callback_action_payload, idempotency_key
       )
       SELECT
         'MISSED_INTAKE_ALERT',
         u.source_id,
         'EXACT_TIME',
         NOW(),
         'QUEUED',
         u.title,
         u.message,
         u.callback_payload,
         u.idempotency_key
       FROM UNNEST(
         $1::uuid[],
         $2::text[],
         $3::text[],
         $4::text[],
         $5::text[]
       ) AS u(source_id, title, message, callback_payload, idempotency_key)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [sourceIds, titles, messages, callbacks, idempotencyKeys]
    );

    return { queued: insRes.rowCount };
  }

  /**
   * Programa el reporte semanal automatico si corresponde al dia y hora configurados.
   */
  static async evaluateWeeklyReportSchedule(
    now: Date = new Date(),
    forceNow = false,
    options?: {
      preloadedSettings?: AlertMonitoringSettings;
      skipExistingCheck?: boolean;
    }
  ): Promise<{ queued: boolean; idempotencyKey?: string }> {
    const settings =
      options?.preloadedSettings ?? (await this.getMonitoringSettings());
    if (!settings.weekly_report_enabled && !forceNow) {
      return { queued: false };
    }

    const tz = settings.timezone || "America/Mexico_City";
    const parts = getClinicalDateParts(tz, now);

    if (
      !forceNow &&
      (parts.dayOfWeek !== settings.weekly_report_day ||
        parts.hour < settings.weekly_report_hour)
    ) {
      return { queued: false };
    }

    const idempotencyKey = forceNow
      ? `WEEKLY_REPORT_MANUAL_${Date.now()}`
      : `WEEKLY_REPORT_${parts.isoWeekKey}`;
    const callbackPayload = truncateCallbackData(
      `ack_report:${parts.isoWeekKey}`
    );

    if (!options?.skipExistingCheck) {
      const existing = await query<{ id: string }>(
        `SELECT id FROM notification_queue WHERE idempotency_key = $1 LIMIT 1`,
        [idempotencyKey]
      );
      if (existing.rows.length > 0) {
        return { queued: false };
      }
    }

    const reportHtml = await this.generateWeeklyBehaviorReportHtml();

    await query(
      `INSERT INTO notification_queue (
         source_type, source_id, stage, trigger_at, status,
         title, message, callback_action_payload, idempotency_key
       ) VALUES (
         'WEEKLY_REPORT', $1::uuid, 'DAY_OF', NOW(), 'QUEUED',
         $2, $3, $4, $5
       )
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        WEEKLY_REPORT_SOURCE_UUID,
        `[REPORTE SEMANAL DE SEGUIMIENTO - ${parts.isoWeekKey}]`,
        reportHtml,
        callbackPayload,
        idempotencyKey,
      ]
    );

    return { queued: true, idempotencyKey };
  }

  /**
   * Encola el recordatorio semanal de peso (exclusivo para PATIENT) si no hay
   * registro en los ultimos 7 dias y aun no se emitio en la semana ISO actual.
   */
  static async evaluateWeightReminderSchedule(
    now: Date = new Date(),
    options?: {
      skipRecentWeightCheck?: boolean;
      skipExistingCheck?: boolean;
    }
  ): Promise<{ queued: boolean; idempotencyKey?: string }> {
    const parts = getClinicalDateParts("America/Mexico_City", now);
    if (parts.hour < 12) {
      return { queued: false };
    }

    const idempotencyKey = `WEIGHT_REMINDER_${parts.isoWeekKey}`;
    if (!options?.skipRecentWeightCheck) {
      const recentRes = await query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1
           FROM patient_weight_logs
           WHERE recorded_date_local >= ($1::date - 6)
         ) AS exists`,
        [parts.dateStr]
      );
      if (recentRes.rows[0]?.exists) {
        return { queued: false };
      }
    }

    if (!options?.skipExistingCheck) {
      const existing = await query<{ id: string }>(
        `SELECT id
         FROM notification_queue
         WHERE source_type = 'WEIGHT_REMINDER'
           AND idempotency_key = $1
         LIMIT 1`,
        [idempotencyKey]
      );
      if (existing.rows.length > 0) {
        return { queued: false };
      }
    }

    const messageHtml =
      `<b>Control de peso</b>\n\n` +
      `No hay registro de peso en los últimos 7 días. Si ya te pesaste, puedes anotarlo aquí mismo.`;

    const insRes = await query<{ id: string }>(
      `INSERT INTO notification_queue (
         source_type, source_id, stage, trigger_at, status,
         title, message, callback_action_payload, idempotency_key
       ) VALUES (
         'WEIGHT_REMINDER', $1::uuid, 'DAY_OF', NOW(), 'QUEUED',
         $2, $3, $4, $5
       )
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        WEIGHT_REMINDER_SOURCE_UUID,
        `Control de peso (${parts.isoWeekKey})`,
        messageHtml,
        truncateCallbackData(`ack_notif:${idempotencyKey}`),
        idempotencyKey,
      ]
    );

    return { queued: (insRes.rowCount ?? 0) > 0, idempotencyKey };
  }

  static async queueWeeklyReportNow(actor = "Admin Web"): Promise<{
    dispatched: number;
    reportHtml: string;
  }> {
    const reportHtml = await this.generateWeeklyBehaviorReportHtml();
    const parts = getClinicalDateParts("America/Mexico_City");
    const idempotencyKey = `WEEKLY_REPORT_MANUAL_${Date.now()}`;
    await query(
      `INSERT INTO notification_queue (
         source_type, source_id, stage, trigger_at, status,
         title, message, callback_action_payload, idempotency_key
       ) VALUES (
         'WEEKLY_REPORT', $1::uuid, 'DAY_OF', NOW(), 'QUEUED',
         $2, $3, $4, $5
       )`,
      [
        WEEKLY_REPORT_SOURCE_UUID,
        `[REPORTE SEMANAL DE SEGUIMIENTO - ${parts.dateStr}]`,
        reportHtml,
        truncateCallbackData(`ack_report:${parts.isoWeekKey}`),
        idempotencyKey,
      ]
    );
    await GovernanceAuditService.log({
      entity_type: "WEEKLY_REPORT",
      entity_id: parts.isoWeekKey,
      entity_label: "Reporte Semanal Admin",
      action: "CREATE",
      actor,
      summary: `Reporte semanal de comportamiento del paciente generado manualmente por ${actor}.`,
    });
    const res = await this.dispatchQueuedNotifications();
    return { dispatched: res.dispatched, reportHtml };
  }

  static async generateWeeklyBehaviorReportHtml(): Promise<string> {
    const parts = getClinicalDateParts("America/Mexico_City");
    type WeeklyPayload = {
      global: {
        total: number;
        taken: number;
        delayed: number;
        skipped: number;
        pending: number;
      };
      by_cluster: Array<{
        cluster_label: string;
        anchor_time: string;
        total: number;
        taken: number;
      }>;
      by_med: Array<{
        med_name: string;
        total: number;
        taken: number;
        pending_or_missed: number;
      }>;
      patient_changes: Array<{
        med_name: string;
        version_number: number;
        change_action: string;
        change_summary: string;
        reviewed_by_admin: boolean;
      }>;
      low_stock: Array<{
        name: string;
        current_stock: number | null;
        presentation: string;
        days_of_supply_remaining: number | null;
      }>;
      events: Array<{
        title: string;
        event_datetime_local: string;
        date_is_estimated: boolean;
      }>;
    };

    const reportRes = await query<{ payload: WeeklyPayload | string }>(
      `WITH
       logs_7d AS (
         SELECT il.status, il.cluster_id, il.medication_id
         FROM intake_logs il
         WHERE il.scheduled_for >= NOW() - INTERVAL '7 days'
       ),
       global_cte AS (
         SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE status = 'TAKEN')::int AS taken,
           COUNT(*) FILTER (WHERE status = 'DELAYED')::int AS delayed,
           COUNT(*) FILTER (WHERE status = 'SKIPPED')::int AS skipped,
           COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending
         FROM logs_7d
       ),
       by_cluster_cte AS (
         SELECT
           COALESCE(ic.label, 'Horario Dedicado') AS cluster_label,
           COALESCE(ic.anchor_time::text, '00:00') AS anchor_time,
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE l.status = 'TAKEN')::int AS taken
         FROM logs_7d l
         LEFT JOIN intake_clusters ic ON ic.id = l.cluster_id
         GROUP BY ic.label, ic.anchor_time
         ORDER BY anchor_time ASC
       ),
       by_med_cte AS (
         SELECT
           m.name AS med_name,
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE l.status = 'TAKEN')::int AS taken,
           COUNT(*) FILTER (WHERE l.status IN ('PENDING', 'SKIPPED'))::int AS pending_or_missed
         FROM logs_7d l
         JOIN medications m ON m.id = l.medication_id
         GROUP BY m.name
         ORDER BY (COUNT(*) FILTER (WHERE l.status = 'TAKEN'))::float / GREATEST(1, COUNT(*)) ASC, m.name ASC
       ),
       patient_changes_cte AS (
         SELECT
           m.name AS med_name,
           mv.version_number,
           mv.change_action,
           mv.change_summary,
           mv.reviewed_by_admin
         FROM medication_versions mv
         JOIN medications m ON m.id = mv.medication_id
         WHERE mv.created_at >= NOW() - INTERVAL '7 days'
           AND mv.changed_by_role = 'PATIENT'
         ORDER BY mv.created_at DESC
         LIMIT 10
       ),
       low_stock_cte AS (
         SELECT
           name,
           current_stock::float8 AS current_stock,
           presentation,
           days_of_supply_remaining::float8 AS days_of_supply_remaining
         FROM medications
         WHERE is_active = TRUE
           AND (
             (days_of_supply_remaining IS NOT NULL AND days_of_supply_remaining <= 7)
             OR current_stock IS NULL
           )
         ORDER BY days_of_supply_remaining ASC NULLS LAST, name ASC
       ),
       events_cte AS (
         SELECT
           title,
           TO_CHAR(event_datetime AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') AS event_datetime_local,
           date_is_estimated
         FROM clinical_events
         WHERE is_completed = FALSE
           AND event_datetime <= NOW() + INTERVAL '14 days'
         ORDER BY event_datetime ASC
         LIMIT 8
       )
       SELECT json_build_object(
         'global', (SELECT row_to_json(global_cte) FROM global_cte),
         'by_cluster', COALESCE((SELECT json_agg(row_to_json(by_cluster_cte)) FROM by_cluster_cte), '[]'::json),
         'by_med', COALESCE((SELECT json_agg(row_to_json(by_med_cte)) FROM by_med_cte), '[]'::json),
         'patient_changes', COALESCE((SELECT json_agg(row_to_json(patient_changes_cte)) FROM patient_changes_cte), '[]'::json),
         'low_stock', COALESCE((SELECT json_agg(row_to_json(low_stock_cte)) FROM low_stock_cte), '[]'::json),
         'events', COALESCE((SELECT json_agg(row_to_json(events_cte)) FROM events_cte), '[]'::json)
       ) AS payload`
    );

    const rawPayload = reportRes.rows[0]?.payload;
    const payload: WeeklyPayload =
      typeof rawPayload === "string"
        ? (JSON.parse(rawPayload) as WeeklyPayload)
        : rawPayload ?? {
            global: { total: 0, taken: 0, delayed: 0, skipped: 0, pending: 0 },
            by_cluster: [],
            by_med: [],
            patient_changes: [],
            low_stock: [],
            events: [],
          };
    const globalRes = { rows: [payload.global] };
    const byClusterRes = { rows: payload.by_cluster ?? [] };
    const byMedRes = { rows: payload.by_med ?? [] };
    const patientChangesRes = { rows: payload.patient_changes ?? [] };
    const lowStockRes = { rows: payload.low_stock ?? [] };
    const eventsRes = { rows: payload.events ?? [] };

    const g = globalRes.rows[0] ?? {
      total: 0,
      taken: 0,
      delayed: 0,
      skipped: 0,
      pending: 0,
    };
    const adherencePct =
      g.total > 0 ? Math.round((g.taken / g.total) * 100) : 100;

    const lines: string[] = [
      `<b>[REPORTE SEMANAL DE SEGUIMIENTO - ${escapeHtml(parts.dateStr)}]</b>`,
      "========================================",
      `<b>1. ADHERENCIA GLOBAL (ULTIMOS 7 DIAS): ${adherencePct}%</b>`,
      `- Tomas confirmadas: <b>${g.taken}/${g.total}</b>`,
      `- Pospuestas: ${g.delayed} | Omitidas: ${g.skipped} | Sin marcar: ${g.pending}`,
      "----------------------------------------",
      "<b>2. CUMPLIMIENTO POR BLOQUE HORARIO</b>",
    ];

    if (byClusterRes.rows.length === 0) {
      lines.push("<code>[SIN REGISTROS] Sin tomas evaluadas en los ultimos 7 dias.</code>");
    } else {
      for (const cl of byClusterRes.rows) {
        const pct = cl.total > 0 ? Math.round((cl.taken / cl.total) * 100) : 100;
        lines.push(
          `- <code>[${escapeHtml(cl.anchor_time.slice(0, 5))}]</code> <b>${escapeHtml(cl.cluster_label)}</b>: ${cl.taken}/${cl.total} (${pct}%)`
        );
      }
    }

    lines.push("----------------------------------------");
    lines.push("<b>3. DETALLE POR MEDICAMENTO (7 DIAS)</b>");
    for (const m of byMedRes.rows) {
      const pct = m.total > 0 ? Math.round((m.taken / m.total) * 100) : 100;
      lines.push(
        `- <b>${escapeHtml(m.med_name)}</b>: ${m.taken}/${m.total} (${pct}%)`
      );
    }

    lines.push("----------------------------------------");
    lines.push("<b>4. CAMBIOS REALIZADOS POR EL PACIENTE (7 DIAS)</b>");
    if (patientChangesRes.rows.length === 0) {
      lines.push("<code>[SIN CAMBIOS] El paciente no edito ni reabastecio medicinas manualmente.</code>");
    } else {
      for (const ch of patientChangesRes.rows) {
        const tag = ch.reviewed_by_admin ? "[REVISADO]" : "[PENDIENTE REVISION]";
        lines.push(
          `<code>${tag}</code> <b>${escapeHtml(ch.med_name)} (v${ch.version_number})</b>: ${escapeHtml(ch.change_summary)}`
        );
      }
    }

    lines.push("----------------------------------------");
    lines.push("<b>5. INVENTARIO CRITICO / PENDIENTE</b>");
    if (lowStockRes.rows.length === 0) {
      lines.push("<code>[OK] Cobertura superior a 7 dias en todo el catalogo.</code>");
    } else {
      for (const ls of lowStockRes.rows) {
        lines.push(
          ls.current_stock === null
            ? `- <code>[PENDIENTE]</code> <b>${escapeHtml(ls.name)}</b> (stock/precio por completar)`
            : `- <code>[CRITICO]</code> <b>${escapeHtml(ls.name)}</b>: ${ls.current_stock} ${escapeHtml(ls.presentation)} (${ls.days_of_supply_remaining}d)`
        );
      }
    }

    lines.push("----------------------------------------");
    lines.push("<b>6. CITAS E INYECCIONES PROXIMOS 14 DIAS</b>");
    if (eventsRes.rows.length === 0) {
      lines.push("<code>[SIN EVENTOS] Sin citas programadas en los proximos 14 dias.</code>");
    } else {
      for (const ev of eventsRes.rows) {
        const dt = ev.event_datetime_local;
        const flag = ev.date_is_estimated ? "[ESTIMADA]" : "[OFICIAL]";
        lines.push(
          `- <code>${flag}</code> <b>${escapeHtml(ev.title)}</b> | ${escapeHtml(dt)}`
        );
      }
    }

    lines.push("========================================");
    return lines.join("\n");
  }

  static async generateRecentChangesHtml(): Promise<string> {
    const res = await query<{
      med_name: string;
      version_number: number;
      change_action: string;
      changed_by_role: string;
      changed_by_actor: string;
      change_summary: string;
      reviewed_by_admin: boolean;
      created_at: string;
    }>(
      `SELECT
         m.name AS med_name,
         mv.version_number,
         mv.change_action,
         mv.changed_by_role,
         mv.changed_by_actor,
         mv.change_summary,
         mv.reviewed_by_admin,
         mv.created_at::text AS created_at
       FROM medication_versions mv
       JOIN medications m ON m.id = mv.medication_id
       ORDER BY mv.created_at DESC
       LIMIT 10`
    );

    const lines: string[] = [
      "<b>[CONTROL DE CAMBIOS EN MEDICAMENTOS]</b>",
      "----------------------------------------",
    ];

    if (res.rows.length === 0) {
      lines.push("<code>[SIN CAMBIOS] No se han registrado ediciones recientes.</code>");
    } else {
      for (const row of res.rows) {
        const tag = row.reviewed_by_admin ? "[REVISADO]" : "[REVISAR]";
        lines.push(
          `<code>${tag}</code> <b>${escapeHtml(row.med_name)} (v${row.version_number})</b> | ${escapeHtml(row.changed_by_actor)}\n  ${escapeHtml(row.change_summary)}`
        );
      }
    }

    lines.push("----------------------------------------");
    lines.push("Usa Inventario > Historial en el panel web para restaurar cualquier version.");
    return lines.join("\n");
  }

  static async dispatchDueQueueOnly(): Promise<{
    dispatched: number;
    failed: number;
    mode: "LIVE_TELEGRAM" | "SIMULATED_LOCAL";
    errors: Array<{ id: string; title: string; error: string }>;
  }> {
    const botToken = getBotToken();
    const mode: "LIVE_TELEGRAM" | "SIMULATED_LOCAL" = botToken
      ? "LIVE_TELEGRAM"
      : "SIMULATED_LOCAL";

    const dueRes = await query<{ has_due_queue: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM notification_queue nq
         WHERE nq.status = 'QUEUED'
           AND nq.trigger_at <= NOW()
           AND nq.retry_count < 5
           AND (nq.locked_until IS NULL OR nq.locked_until < NOW())
       ) AS has_due_queue`
    );
    if (!dueRes.rows[0]?.has_due_queue) {
      return { dispatched: 0, failed: 0, mode, errors: [] };
    }

    return this.claimAndDispatchDueQueue(botToken, mode, []);
  }

  static async dispatchQueuedNotifications(): Promise<{
    dispatched: number;
    failed: number;
    mode: "LIVE_TELEGRAM" | "SIMULATED_LOCAL";
    errors: Array<{ id: string; title: string; error: string }>;
  }> {
    const preflightErrors: Array<{ id: string; title: string; error: string }> =
      [];
    const now = new Date();
    const cdmxParts = getClinicalDateParts("America/Mexico_City", now);
    const todayStr = cdmxParts.dateStr;
    const weeklyKeyCdmx = `WEEKLY_REPORT_${cdmxParts.isoWeekKey}`;
    const weightReminderKeyCdmx = `WEIGHT_REMINDER_${cdmxParts.isoWeekKey}`;
    const botToken = getBotToken();
    const mode: "LIVE_TELEGRAM" | "SIMULATED_LOCAL" = botToken
      ? "LIVE_TELEGRAM"
      : "SIMULATED_LOCAL";

    type PreflightRow = AlertMonitoringSettings & {
      has_active_schedules: boolean;
      has_today_logs: boolean;
      has_today_med_notifs: boolean;
      has_weekly_report: boolean;
      has_recent_weight: boolean;
      has_weekly_weight_reminder: boolean;
      has_due_queue: boolean;
      earliest_pending_anchor_mins: number | null;
    };

    let preflight: PreflightRow | null = null;
    try {
      const preflightRes = await query<PreflightRow>(
        `SELECT
           ams.id,
           ams.timezone,
           ams.missed_block_grace_mins,
           ams.missed_block_alerts_enabled,
           ams.weekly_report_enabled,
           ams.weekly_report_day,
           ams.weekly_report_hour,
           ams.notify_admin_on_patient_change,
           ams.updated_at,
           EXISTS (
             SELECT 1
             FROM medication_schedules ms
             JOIN medications m ON m.id = ms.medication_id
             WHERE ms.is_active = TRUE AND m.is_active = TRUE
           ) AS has_active_schedules,
           EXISTS (
             SELECT 1
             FROM intake_logs il
             JOIN medications m ON m.id = il.medication_id
             WHERE il.scheduled_date_local = $1::date
               AND m.is_active = TRUE
           ) AS has_today_logs,
           EXISTS (
             SELECT 1
             FROM notification_queue nq
             WHERE nq.source_type = 'MEDICATION_INTAKE'
               AND (nq.trigger_at AT TIME ZONE 'America/Mexico_City')::date = $1::date
           ) AS has_today_med_notifs,
           EXISTS (
             SELECT 1
             FROM notification_queue nq
             WHERE nq.idempotency_key = $2
           ) AS has_weekly_report,
           EXISTS (
             SELECT 1
             FROM patient_weight_logs pwl
             WHERE pwl.recorded_date_local >= ($1::date - 6)
           ) AS has_recent_weight,
           EXISTS (
             SELECT 1
             FROM notification_queue nq
             WHERE nq.source_type = 'WEIGHT_REMINDER'
               AND nq.idempotency_key = $3
           ) AS has_weekly_weight_reminder,
           EXISTS (
             SELECT 1
             FROM notification_queue nq
             WHERE nq.status = 'QUEUED'
               AND nq.trigger_at <= NOW()
               AND nq.retry_count < 5
               AND (nq.locked_until IS NULL OR nq.locked_until < NOW())
           ) AS has_due_queue,
           (
             SELECT MIN(
               EXTRACT(HOUR FROM COALESCE(
                 ic.anchor_time,
                 ms.effective_clustered_time,
                 (il.scheduled_for AT TIME ZONE ams.timezone)::time
               ))::int * 60 +
               EXTRACT(MINUTE FROM COALESCE(
                 ic.anchor_time,
                 ms.effective_clustered_time,
                 (il.scheduled_for AT TIME ZONE ams.timezone)::time
               ))::int
             )
             FROM intake_logs il
             JOIN medications m ON m.id = il.medication_id
             LEFT JOIN intake_clusters ic ON ic.id = il.cluster_id AND ic.is_active = TRUE
             LEFT JOIN medication_schedules ms ON ms.id = il.schedule_id
             WHERE il.scheduled_date_local = $1::date
               AND il.status = 'PENDING'
               AND m.is_active = TRUE
               AND (il.cluster_id IS NULL OR ic.id IS NOT NULL)
               AND NOT EXISTS (
                 SELECT 1
                 FROM notification_queue mq
                 WHERE mq.idempotency_key = CASE
                   WHEN ic.id IS NOT NULL THEN 'MISSED_CLUSTER_' || ic.id::text || '_' || $1::text
                   ELSE 'MISSED_LOG_' || il.id::text || '_' || $1::text
                 END
               )
           ) AS earliest_pending_anchor_mins
         FROM alert_monitoring_settings ams
         WHERE ams.id = 1
         LIMIT 1`,
        [todayStr, weeklyKeyCdmx, weightReminderKeyCdmx]
      );
      preflight = preflightRes.rows[0] ?? null;
    } catch (err) {
      preflightErrors.push({
        id: "PREFLIGHT_DAILY_GEN",
        title: "Preflight de cola y monitoreo",
        error: redactTelegramToken(
          err instanceof Error ? err.message : "Error desconocido"
        ),
      });
    }

    const settings: AlertMonitoringSettings = preflight
      ? {
          id: preflight.id,
          timezone: preflight.timezone,
          missed_block_grace_mins: preflight.missed_block_grace_mins,
          missed_block_alerts_enabled: preflight.missed_block_alerts_enabled,
          weekly_report_enabled: preflight.weekly_report_enabled,
          weekly_report_day: preflight.weekly_report_day,
          weekly_report_hour: preflight.weekly_report_hour,
          notify_admin_on_patient_change:
            preflight.notify_admin_on_patient_change,
          updated_at: preflight.updated_at,
        }
      : DEFAULT_MONITORING_SETTINGS;

    let mayHaveEnqueued = preflight === null;
    let ranDailyGeneration = false;

    const shouldGenerateDaily =
      !preflight ||
      (preflight.has_active_schedules &&
        !(preflight.has_today_logs && preflight.has_today_med_notifs));

    if (shouldGenerateDaily) {
      ranDailyGeneration = true;
      try {
        const { DoseClusteringService } = await import(
          "./dose-clustering.service"
        );
        const genRes =
          await DoseClusteringService.generateDailyIntakeLogsAndAlerts(
            todayStr
          );
        if (genRes.queuedNotifications > 0 || genRes.createdLogs > 0) {
          mayHaveEnqueued = true;
        }
      } catch (err) {
        preflightErrors.push({
          id: "PREFLIGHT_DAILY_GEN",
          title: "Generacion autonoma diaria de tomas",
          error: redactTelegramToken(
            err instanceof Error ? err.message : "Error desconocido"
          ),
        });
      }
    }

    const tz = settings.timezone || "America/Mexico_City";
    const tzParts =
      tz === "America/Mexico_City"
        ? cdmxParts
        : getClinicalDateParts(tz, now);

    const isDefaultCdmx = tz === "America/Mexico_City";
    const shouldCheckMissed =
      settings.missed_block_alerts_enabled &&
      (!preflight ||
        ranDailyGeneration ||
        !isDefaultCdmx ||
        (preflight.earliest_pending_anchor_mins !== null &&
          tzParts.totalMinutes >=
            preflight.earliest_pending_anchor_mins +
              settings.missed_block_grace_mins));

    if (shouldCheckMissed) {
      try {
        const missedRes = await this.evaluateMissedBlockAlerts(now, {
          preloadedSettings: settings,
        });
        if (missedRes.queued > 0) {
          mayHaveEnqueued = true;
        }
      } catch (err) {
        preflightErrors.push({
          id: "PREFLIGHT_MISSED_BLOCKS",
          title: "Evaluacion de bloques atrasados",
          error: redactTelegramToken(
            err instanceof Error ? err.message : "Error desconocido"
          ),
        });
      }
    }

    const shouldCheckWeekly =
      settings.weekly_report_enabled &&
      tzParts.dayOfWeek === settings.weekly_report_day &&
      tzParts.hour >= settings.weekly_report_hour &&
      (!preflight || !isDefaultCdmx || !preflight.has_weekly_report);

    if (shouldCheckWeekly) {
      try {
        const weeklyRes = await this.evaluateWeeklyReportSchedule(now, false, {
          preloadedSettings: settings,
          skipExistingCheck: Boolean(preflight && isDefaultCdmx),
        });
        if (weeklyRes.queued) {
          mayHaveEnqueued = true;
        }
      } catch (err) {
        preflightErrors.push({
          id: "PREFLIGHT_WEEKLY_REPORT",
          title: "Programacion de reporte semanal",
          error: redactTelegramToken(
            err instanceof Error ? err.message : "Error desconocido"
          ),
        });
      }
    }

    const shouldCheckWeightReminder =
      cdmxParts.hour >= 12 &&
      (!preflight ||
        (!preflight.has_recent_weight && !preflight.has_weekly_weight_reminder));

    if (shouldCheckWeightReminder) {
      try {
        const weightRes = await this.evaluateWeightReminderSchedule(now, {
          skipRecentWeightCheck: Boolean(preflight),
          skipExistingCheck: Boolean(preflight),
        });
        if (weightRes.queued) {
          mayHaveEnqueued = true;
        }
      } catch (err) {
        preflightErrors.push({
          id: "PREFLIGHT_WEIGHT_REMINDER",
          title: "Recordatorio semanal de peso",
          error: redactTelegramToken(
            err instanceof Error ? err.message : "Error desconocido"
          ),
        });
      }
    }

    if (preflight && !preflight.has_due_queue && !mayHaveEnqueued) {
      return {
        dispatched: 0,
        failed: preflightErrors.length,
        mode,
        errors: preflightErrors,
      };
    }

    return this.claimAndDispatchDueQueue(botToken, mode, preflightErrors);
  }

  private static async claimAndDispatchDueQueue(
    botToken: string | null,
    mode: "LIVE_TELEGRAM" | "SIMULATED_LOCAL",
    preflightErrors: Array<{ id: string; title: string; error: string }>
  ): Promise<{
    dispatched: number;
    failed: number;
    mode: "LIVE_TELEGRAM" | "SIMULATED_LOCAL";
    errors: Array<{ id: string; title: string; error: string }>;
  }> {
    // Fase A (transaccion corta): reclamar hasta 10 filas vencidas con lease de 90s
    const claimedRows = await withTransaction(async (tx) => {
      const queueRes = await tx.query<QueuedNotificationRow>(
        `SELECT *,
           (trigger_at AT TIME ZONE 'America/Mexico_City')::date::text AS trigger_date_local
         FROM notification_queue
         WHERE status = 'QUEUED'
           AND trigger_at <= NOW()
           AND retry_count < 5
           AND (locked_until IS NULL OR locked_until < NOW())
         ORDER BY trigger_at ASC
         LIMIT 10
         FOR UPDATE SKIP LOCKED`
      );

      if (queueRes.rows.length === 0) {
        return [];
      }

      const claimedIds = queueRes.rows.map((r) => r.id);
      await tx.query(
        `UPDATE notification_queue
         SET locked_until = NOW() + INTERVAL '90 seconds'
         WHERE id = ANY($1::uuid[])`,
        [claimedIds]
      );

      return queueRes.rows;
    });

    if (claimedRows.length === 0) {
      return {
        dispatched: 0,
        failed: preflightErrors.length,
        mode,
        errors: preflightErrors,
      };
    }

    const recipientsRes = await query<TelegramRecipientRow>(
      `SELECT *
       FROM telegram_recipients
       WHERE is_active = TRUE
       ORDER BY created_at ASC`
    );
    const activeRecipients = recipientsRes.rows;

    let dispatched = 0;
    let failed = preflightErrors.length;
    let simOffset = 0;
    const failureDetails: Array<{ id: string; title: string; error: string }> = [
      ...preflightErrors,
    ];
    const deadlineMs = Date.now() + 6500;

    // Fase B (fuera de transaccion): envio HTTP con timeout 4s y persistencia inmediata por fila
    for (let idx = 0; idx < claimedRows.length; idx += 1) {
      if (idx > 0 && Date.now() >= deadlineMs) {
        const remainingIds = claimedRows.slice(idx).map((r) => r.id);
        await query(
          `UPDATE notification_queue
           SET locked_until = NULL
           WHERE id = ANY($1::uuid[])`,
          [remainingIds]
        ).catch(() => {});
        break;
      }

      const notif = claimedRows[idx];
      let htmlBody =
        notif.source_type === "WEEKLY_REPORT" ||
        notif.source_type === "MISSED_INTAKE_ALERT" ||
        notif.source_type === "PATIENT_CHANGE_ALERT" ||
        notif.source_type === "WEIGHT_REMINDER"
          ? notif.message
          : `<b>${escapeHtml(notif.title)}</b>\n${notif.message}`;
      let replyMarkup: InlineKeyboardMarkup;
      let updatedMessageText: string | null = null;

      if (notif.source_type === "MEDICATION_INTAKE") {
        const isSingleLogNotif =
          notif.idempotency_key.startsWith("LOG_") ||
          Boolean(notif.callback_action_payload?.startsWith("ack_log:"));

        if (isSingleLogNotif) {
          const singleRes = await query<{
            intake_log_id: string;
            status: IntakeStatus;
            med_name: string;
            quantity_deducted: number;
            presentation: string;
            intake_rule: IntakeConstraint;
            effective_time: string;
          }>(
            `SELECT
               il.id AS intake_log_id,
               il.status,
               m.name AS med_name,
               il.quantity_deducted::float8 AS quantity_deducted,
               m.presentation,
               m.intake_rule,
               COALESCE(
                 ms.effective_clustered_time::text,
                 (il.scheduled_for AT TIME ZONE 'America/Mexico_City')::time::text
               ) AS effective_time
             FROM intake_logs il
             JOIN medications m ON m.id = il.medication_id
             LEFT JOIN medication_schedules ms ON ms.id = il.schedule_id
             WHERE il.id = $1::uuid
               AND m.is_active = TRUE
             LIMIT 1`,
            [notif.source_id]
          );
          const singleRow = singleRes.rows[0];
          if (!singleRow || singleRow.status !== "PENDING") {
            await query(
              `UPDATE notification_queue
               SET status = 'ACKNOWLEDGED',
                   acknowledged_at = COALESCE(acknowledged_at, NOW()),
                   acknowledged_by_chat_id = COALESCE(acknowledged_by_chat_id, 'SYSTEM_ALREADY_TAKEN'),
                   locked_until = NULL
               WHERE id = $1`,
              [notif.id]
            );
            continue;
          }

          const hhmm = singleRow.effective_time.slice(0, 5);
          htmlBody = this.formatClusterStateHtml(
            "Medicamento individual",
            hhmm,
            [
              {
                name: singleRow.med_name,
                dose: formatHumanDose(
                  singleRow.quantity_deducted,
                  singleRow.presentation
                ),
                ruleLabel: singleRow.intake_rule,
                status: singleRow.status,
              },
            ]
          );
          updatedMessageText = htmlBody;
          replyMarkup = {
            inline_keyboard: [
              [
                {
                  text: "Confirmar",
                  callback_data: truncateCallbackData(
                    `ack_log:${singleRow.intake_log_id}`
                  ),
                },
                {
                  text: "Posponer (15 min)",
                  callback_data: truncateCallbackData(`snooze:${notif.id}:15`),
                },
              ],
            ],
          };
        } else {
          const payloadDateMatch =
            notif.callback_action_payload?.match(
              /^ack_cluster:[0-9a-f-]+:(\d{4}-\d{2}-\d{2})$/i
            ) ??
            notif.idempotency_key.match(
              /^CLUSTER_[0-9a-f-]+_(\d{4}-\d{2}-\d{2})$/i
            );
          const triggerDate =
            payloadDateMatch?.[1] ||
            notif.trigger_date_local ||
            getClinicalDateParts("America/Mexico_City").dateStr;
          const clusterState = await this.getClusterStateForDate(
            notif.source_id,
            triggerDate
          );

          if (!clusterState || clusterState.pendingItems.length === 0) {
            await query(
              `UPDATE notification_queue
               SET status = 'ACKNOWLEDGED',
                   acknowledged_at = COALESCE(acknowledged_at, NOW()),
                   acknowledged_by_chat_id = COALESCE(acknowledged_by_chat_id, 'SYSTEM_ALREADY_TAKEN'),
                   locked_until = NULL
               WHERE id = $1`,
              [notif.id]
            );
            continue;
          }

          const footerStatus =
            clusterState.takenCount > 0
              ? `Confirmado parcialmente (${clusterState.takenCount}/${clusterState.totalCount}).`
              : "";

          htmlBody = this.formatClusterStateHtml(
            clusterState.label,
            clusterState.timeHHMM,
            clusterState.items,
            footerStatus
          );
          updatedMessageText = htmlBody;
          replyMarkup = this.buildClusterInlineKeyboard(
            notif.id,
            notif.source_id,
            triggerDate,
            clusterState.pendingItems
          );
        }
      } else if (notif.source_type === "RESTOCK_ALERT") {
        const medRes = await query<{ units_per_package: number }>(
          `SELECT units_per_package::float8 AS units_per_package
           FROM medications
           WHERE id = $1::uuid`,
          [notif.source_id]
        );
        const unitsPerPackage = Number(
          medRes.rows[0]?.units_per_package ?? 30
        );
        replyMarkup = this.buildRestockInlineKeyboard(
          notif.source_id,
          unitsPerPackage
        );
      } else {
        replyMarkup = this.buildInlineKeyboard(notif);
      }

      const targets = activeRecipients.filter((r) =>
        recipientMatchesSourceType(r, notif.source_type)
      );

      if (targets.length === 0) {
        const noTargetErr = `Sin destinatarios activos habilitados para ${notif.source_type}.`;
        await query(
          `UPDATE notification_queue
           SET retry_count = retry_count + 1,
               last_error = $2,
               locked_until = NULL
           WHERE id = $1`,
          [notif.id, noTargetErr]
        );
        failureDetails.push({
          id: notif.id,
          title: notif.title,
          error: noTargetErr,
        });
        failed += 1;
        continue;
      }

      const delivered: DeliveredMessageRef[] = [];
      const errors: string[] = [];

      const clampedBody = clampTelegramHtml(htmlBody, 4096);

      for (const recipient of targets) {
        if (botToken) {
          try {
            const resp = await callTelegramApi<{ message_id: number }>(
              botToken,
              "sendMessage",
              {
                chat_id: recipient.telegram_chat_id,
                text: clampedBody,
                parse_mode: "HTML",
                reply_markup: replyMarkup,
              }
            );
            if (resp.result?.message_id !== undefined) {
              delivered.push({
                chat_id: recipient.telegram_chat_id,
                message_id: resp.result.message_id,
              });
            }
          } catch (err) {
            const detail =
              err instanceof Error
                ? redactTelegramToken(err.message)
                : "Error desconocido";
            errors.push(`${recipient.telegram_chat_id}: ${detail}`);
          }
        } else {
          delivered.push({
            chat_id: recipient.telegram_chat_id,
            message_id: Math.floor(Date.now() / 1000) + simOffset,
            simulated: true,
          });
          simOffset += 1;
        }
      }

      if (delivered.length > 0) {
        const existingRefs = parseDeliveredMessageRefs(
          notif.telegram_message_ids
        );
        const mergedRefs = mergeDeliveredMessageRefs(existingRefs, delivered);
        const partialErr = errors.length > 0 ? errors.join(" | ") : null;

        await query(
          `UPDATE notification_queue
           SET telegram_message_ids = $2::jsonb,
               status = 'SENT',
               sent_at = NOW(),
               last_error = $3,
               message = COALESCE($4, message),
               locked_until = NULL
           WHERE id = $1`,
          [
            notif.id,
            JSON.stringify(mergedRefs),
            partialErr,
            updatedMessageText,
          ]
        );
        if (partialErr) {
          failureDetails.push({
            id: notif.id,
            title: notif.title,
            error: `Envio parcial con errores: ${partialErr}`,
          });
        }
        dispatched += 1;
      } else {
        const fullErr = errors.join(" | ") || "Fallo al enviar notificacion.";
        await query(
          `UPDATE notification_queue
           SET retry_count = retry_count + 1,
               last_error = $2,
               locked_until = NULL
           WHERE id = $1`,
          [notif.id, fullErr]
        );
        failureDetails.push({
          id: notif.id,
          title: notif.title,
          error: fullErr,
        });
        failed += 1;
      }
    }

    return { dispatched, failed, mode, errors: failureDetails };
  }

  static async generatePatientInventoryHtml(): Promise<string> {
    const medsRes = await query<{
      name: string;
      presentation: string;
      current_stock: number | null;
      days_of_supply_remaining: number | null;
    }>(
      `SELECT
         name,
         presentation,
         current_stock::float8 AS current_stock,
         days_of_supply_remaining::float8 AS days_of_supply_remaining
       FROM medications
       WHERE is_active = TRUE
       ORDER BY
         CASE WHEN current_stock IS NULL THEN 1 ELSE 0 END ASC,
         days_of_supply_remaining ASC NULLS LAST,
         name ASC`
    );

    const lines: string[] = ["<b>Estado de inventario</b>"];
    if (medsRes.rows.length === 0) {
      lines.push("", "No hay medicamentos activos registrados.");
      return lines.join("\n");
    }

    const formatDaysSuffix = (days: number | null): string => {
      if (days === null || !Number.isFinite(days) || days >= 999) return "";
      const rounded = Math.round(days);
      return ` (${rounded} ${rounded === 1 ? "día" : "días"})`;
    };

    const lowStock = medsRes.rows.filter(
      (m) =>
        m.current_stock !== null &&
        m.days_of_supply_remaining !== null &&
        m.days_of_supply_remaining <= 7
    );
    const covered = medsRes.rows.filter(
      (m) =>
        m.current_stock !== null &&
        (m.days_of_supply_remaining === null ||
          m.days_of_supply_remaining > 7)
    );
    const noStock = medsRes.rows.filter((m) => m.current_stock === null);

    if (lowStock.length > 0) {
      lines.push("", "<b>Por agotarse</b>");
      for (const med of lowStock) {
        const stockText = formatHumanDose(
          med.current_stock as number,
          med.presentation
        );
        lines.push(
          `- ${escapeHtml(med.name)}: ${escapeHtml(stockText)}${formatDaysSuffix(med.days_of_supply_remaining)}`
        );
      }
    }

    if (covered.length > 0) {
      lines.push("", "<b>Con cobertura</b>");
      for (const med of covered) {
        const stockText = formatHumanDose(
          med.current_stock as number,
          med.presentation
        );
        lines.push(
          `- ${escapeHtml(med.name)}: ${escapeHtml(stockText)}${formatDaysSuffix(med.days_of_supply_remaining)}`
        );
      }
    }

    if (noStock.length > 0) {
      lines.push("", "<b>Sin stock registrado</b>");
      for (const med of noStock) {
        lines.push(`- ${escapeHtml(med.name)}`);
      }
    }

    return lines.join("\n");
  }

  static async generateEstadoHtml(isPatient = false): Promise<string> {
    if (isPatient) {
      return this.generatePatientInventoryHtml();
    }

    const todayStr = getClinicalDateParts("America/Mexico_City").dateStr;
    const { DoseClusteringService } = await import(
      "./dose-clustering.service"
    );
    await DoseClusteringService.generateDailyIntakeLogsAndAlerts(todayStr);

    type EstadoPayload = {
      pending: Array<{
        cluster_id: string | null;
        cluster_label: string | null;
        anchor_time: string | null;
        med_name: string;
        quantity_deducted: number;
        presentation: string;
        intake_rule: IntakeConstraint;
      }>;
      low_stock: Array<{
        name: string;
        current_stock: number;
        presentation: string;
        days_of_supply_remaining: number;
      }>;
      pending_data: Array<{
        name: string;
        current_stock: number | null;
        package_price: number | null;
        units_per_package: number | null;
      }>;
      events: Array<{
        title: string;
        category: EventCategory;
        event_datetime_local: string;
        specialist_or_center: string | null;
        is_past: boolean;
      }>;
      topics: Array<{
        title: string;
        status: TaskStatus;
        priority: number;
        progress_percentage: number;
        deadline_local: string;
      }>;
    };

    const estadoRes = await query<{ payload: EstadoPayload | string }>(
      `WITH
       pending_cte AS (
         SELECT
           il.cluster_id,
           ic.label AS cluster_label,
           COALESCE(ic.anchor_time::text, (il.scheduled_for AT TIME ZONE 'America/Mexico_City')::time::text) AS anchor_time,
           m.name AS med_name,
           il.quantity_deducted::float8 AS quantity_deducted,
           m.presentation,
           m.intake_rule
         FROM intake_logs il
         JOIN medications m ON m.id = il.medication_id
         LEFT JOIN intake_clusters ic ON ic.id = il.cluster_id
         WHERE il.scheduled_date_local = $1::date
           AND il.status = 'PENDING'
           AND m.is_active = TRUE
         ORDER BY anchor_time ASC, m.name ASC
       ),
       low_stock_cte AS (
         SELECT
           name,
           current_stock::float8 AS current_stock,
           presentation,
           days_of_supply_remaining::float8 AS days_of_supply_remaining
         FROM medications
         WHERE is_active = TRUE
           AND days_of_supply_remaining IS NOT NULL
           AND days_of_supply_remaining <= 7
         ORDER BY days_of_supply_remaining ASC, name ASC
       ),
       pending_data_cte AS (
         SELECT
           name,
           current_stock::float8 AS current_stock,
           package_price::float8 AS package_price,
           units_per_package::float8 AS units_per_package
         FROM medications
         WHERE is_active = TRUE
           AND (current_stock IS NULL OR package_price IS NULL OR units_per_package IS NULL)
         ORDER BY name ASC
       ),
       events_cte AS (
         SELECT
           title,
           category,
           TO_CHAR(event_datetime AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') AS event_datetime_local,
           specialist_or_center,
           (event_datetime < NOW()) AS is_past
         FROM clinical_events
         WHERE is_completed = FALSE
         ORDER BY
           CASE WHEN event_datetime < NOW() THEN 1 ELSE 0 END ASC,
           event_datetime ASC
         LIMIT 5
       ),
       topics_cte AS (
         SELECT
           title,
           status,
           priority,
           progress_percentage,
           TO_CHAR(deadline_at AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD') AS deadline_local
         FROM follow_up_topics
         WHERE status != 'COMPLETED'
         ORDER BY priority ASC, deadline_at ASC
         LIMIT 5
       )
       SELECT json_build_object(
         'pending', COALESCE((SELECT json_agg(row_to_json(pending_cte)) FROM pending_cte), '[]'::json),
         'low_stock', COALESCE((SELECT json_agg(row_to_json(low_stock_cte)) FROM low_stock_cte), '[]'::json),
         'pending_data', COALESCE((SELECT json_agg(row_to_json(pending_data_cte)) FROM pending_data_cte), '[]'::json),
         'events', COALESCE((SELECT json_agg(row_to_json(events_cte)) FROM events_cte), '[]'::json),
         'topics', COALESCE((SELECT json_agg(row_to_json(topics_cte)) FROM topics_cte), '[]'::json)
       ) AS payload`,
      [todayStr]
    );

    const rawPayload = estadoRes.rows[0]?.payload;
    const payload: EstadoPayload =
      typeof rawPayload === "string"
        ? (JSON.parse(rawPayload) as EstadoPayload)
        : rawPayload ?? {
            pending: [],
            low_stock: [],
            pending_data: [],
            events: [],
            topics: [],
          };
    const pendingRes = { rows: payload.pending ?? [] };
    const lowStockRes = { rows: payload.low_stock ?? [] };
    const pendingDataRes = { rows: payload.pending_data ?? [] };
    const eventsRes = { rows: payload.events ?? [] };
    const topicsRes = { rows: payload.topics ?? [] };

    const groupedBlocks = new Map<
      string,
      { label: string; timeHHMM: string; items: string[] }
    >();
    for (const row of pendingRes.rows) {
      const key = row.cluster_id ?? "UNCLUSTERED";
      const timeHHMM = (row.anchor_time ?? "00:00").slice(0, 5);
      const label = row.cluster_label ?? "Tomas Individuales";
      const existing = groupedBlocks.get(key) ?? { label, timeHHMM, items: [] };
      existing.items.push(
        `  - ${escapeHtml(row.med_name)} | ${row.quantity_deducted} ${escapeHtml(row.presentation)} | ${escapeHtml(INTAKE_RULE_LABEL[row.intake_rule])}`
      );
      groupedBlocks.set(key, existing);
    }

    const lines: string[] = [
      `<b>[ESTADO CLINICO CONSOLIDADO - ${escapeHtml(todayStr)}]</b>`,
      "========================================",
      "<b>1. BLOQUES PENDIENTES HOY</b>",
    ];

    if (groupedBlocks.size === 0) {
      lines.push("<code>[OK] Sin tomas pendientes para hoy.</code>");
    } else {
      for (const block of groupedBlocks.values()) {
        lines.push(
          `<code>[${escapeHtml(block.timeHHMM)}]</code> <b>${escapeHtml(block.label)}</b>`
        );
        lines.push(...block.items);
      }
    }

    lines.push("----------------------------------------");
    lines.push("<b>2. INVENTARIO CRITICO (&lt;= 7 DIAS)</b>");
    if (lowStockRes.rows.length === 0) {
      lines.push("<code>[OK] Cobertura farmacologica estable.</code>");
    } else {
      for (const med of lowStockRes.rows) {
        lines.push(
          `<code>[CRITICO]</code> <b>${escapeHtml(med.name)}</b> | Stock: ${med.current_stock} ${escapeHtml(med.presentation)} | Restante: ${med.days_of_supply_remaining} d`
        );
      }
    }

    lines.push("----------------------------------------");
    lines.push("<b>3. PROXIMOS EVENTOS CLINICOS (TOP 5)</b>");
    if (eventsRes.rows.length === 0) {
      lines.push("<code>[SIN EVENTOS] No hay eventos pendientes.</code>");
    } else {
      for (const evt of eventsRes.rows) {
        const dt = evt.event_datetime_local;
        const spec = evt.specialist_or_center
          ? ` | ${escapeHtml(evt.specialist_or_center)}`
          : "";
        const pastMark = evt.is_past ? " (pendiente de confirmar)" : "";
        lines.push(
          `<code>${escapeHtml(EVENT_CATEGORY_TAG[evt.category])}</code> <b>${escapeHtml(evt.title)}</b> | ${escapeHtml(dt)}${spec}${pastMark}`
        );
      }
    }

    lines.push("----------------------------------------");
    lines.push("<b>4. TEMAS DE SEGUIMIENTO ABIERTOS (TOP 5)</b>");
    if (topicsRes.rows.length === 0) {
      lines.push("<code>[SIN TEMAS] No hay gestiones abiertas.</code>");
    } else {
      for (const topic of topicsRes.rows) {
        const dl = topic.deadline_local;
        const prio = PRIORITY_TAG[topic.priority] ?? `[P${topic.priority}]`;
        lines.push(
          `<code>${escapeHtml(prio)}</code> <b>${escapeHtml(topic.title)}</b> | ${escapeHtml(TASK_STATUS_TAG[topic.status])} | ${topic.progress_percentage}% | Limite: ${escapeHtml(dl)}`
        );
      }
    }

    if (pendingDataRes.rows.length > 0) {
      lines.push("----------------------------------------");
      lines.push("<b>5. FARMACOS CON DATOS PENDIENTES</b>");
      for (const pm of pendingDataRes.rows) {
        const missing: string[] = [];
        if (pm.current_stock === null) missing.push("Stock");
        if (pm.package_price === null) missing.push("Precio");
        if (pm.units_per_package === null) missing.push("Envase");
        lines.push(
          `<code>[PENDIENTE]</code> <b>${escapeHtml(pm.name)}</b> | Faltan: ${escapeHtml(missing.join(", "))}`
        );
      }
    }

    lines.push("========================================");
    return lines.join("\n");
  }

  static async syncClusterStateFromWeb(
    clusterId: string,
    dateStr: string
  ): Promise<void> {
    if (!UUID_REGEX.test(clusterId) || !DATE_STR_REGEX.test(dateStr)) {
      return;
    }

    const idempotencyKey = `CLUSTER_${clusterId}_${dateStr}`;
    const notifRes = await query<{
      id: string;
      telegram_message_ids: unknown;
    }>(
      `SELECT id, telegram_message_ids
       FROM notification_queue
       WHERE source_type = 'MEDICATION_INTAKE'
         AND source_id = $1::uuid
         AND idempotency_key = $2
       LIMIT 1`,
      [clusterId, idempotencyKey]
    );

    const notif = notifRes.rows[0];
    if (!notif) {
      return;
    }

    const clusterState = await this.getClusterStateForDate(clusterId, dateStr);
    if (!clusterState) {
      return;
    }

    let syncedHtml: string;
    let replyMarkup: InlineKeyboardMarkup;

    if (clusterState.pendingItems.length > 0) {
      const footerStatus =
        clusterState.takenCount > 0
          ? `Confirmado parcialmente (${clusterState.takenCount}/${clusterState.totalCount}).`
          : "";

      syncedHtml = this.formatClusterStateHtml(
        clusterState.label,
        clusterState.timeHHMM,
        clusterState.items,
        footerStatus
      );
      replyMarkup = this.buildClusterInlineKeyboard(
        notif.id,
        clusterId,
        dateStr,
        clusterState.pendingItems
      );

      await query(
        `UPDATE notification_queue
         SET message = $2
         WHERE id = $1::uuid`,
        [notif.id, syncedHtml]
      );
    } else {
      const hhmm = formatLocalHHMM();
      syncedHtml = this.formatClusterStateHtml(
        clusterState.label,
        clusterState.timeHHMM,
        clusterState.items,
        `Confirmado a las ${hhmm}.`
      );
      replyMarkup = { inline_keyboard: [] };

      await query(
        `UPDATE notification_queue
         SET message = $2,
             status = 'ACKNOWLEDGED',
             acknowledged_at = COALESCE(acknowledged_at, NOW()),
             acknowledged_by_chat_id = COALESCE(acknowledged_by_chat_id, 'CONSOLA_WEB')
         WHERE id = $1::uuid`,
        [notif.id, syncedHtml]
      );
    }

    const botToken = getBotToken();
    const refs = parseDeliveredMessageRefs(notif.telegram_message_ids);
    if (!botToken || refs.length === 0) {
      return;
    }

    for (const ref of refs) {
      if (ref.simulated) continue;
      await editTelegramMessageSafe(
        botToken,
        ref.chat_id,
        ref.message_id,
        syncedHtml,
        replyMarkup
      );
    }
  }

  static async syncRestockFromWeb(
    medication: {
      id: string;
      name: string;
      presentation: string;
      current_stock: number;
      days_of_supply_remaining: number;
    },
    notifications: Array<{
      id: string;
      title: string;
      message: string;
      telegram_message_ids: unknown;
    }>
  ): Promise<void> {
    if (notifications.length === 0) {
      return;
    }

    const botToken = getBotToken();

    for (const notif of notifications) {
      const updatedHtml = [
        `<b>${escapeHtml(notif.title)}</b>`,
        `Inventario actualizado: ${medication.current_stock} (${escapeHtml(medication.presentation)}) | Cobertura: ${medication.days_of_supply_remaining} dias.`,
        "<code>[ACTUALIZADO DESDE EL PANEL WEB]</code>",
      ].join("\n");

      await query(
        `UPDATE notification_queue
         SET message = $2
         WHERE id = $1::uuid`,
        [notif.id, updatedHtml]
      );

      const refs = parseDeliveredMessageRefs(notif.telegram_message_ids);
      if (!botToken || refs.length === 0) {
        continue;
      }

      for (const ref of refs) {
        if (ref.simulated) continue;
        await editTelegramMessageSafe(
          botToken,
          ref.chat_id,
          ref.message_id,
          updatedHtml,
          { inline_keyboard: [] }
        );
      }
    }
  }

  private static async resolveRecipientByChat(
    chatOrUserId: string
  ): Promise<TelegramRecipientRow | null> {
    const res = await query<TelegramRecipientRow>(
      `SELECT * FROM telegram_recipients
       WHERE telegram_chat_id = $1 AND is_active = TRUE
       LIMIT 1`,
      [chatOrUserId]
    );
    return res.rows[0] ?? null;
  }

  static async handleWebhookUpdate(
    update: TelegramUpdatePayload,
    secretTokenHeader?: string | null,
    options?: { skipSecretCheck?: boolean }
  ): Promise<{
    ok: boolean;
    unauthorized?: boolean;
    configMissing?: boolean;
    action?: string;
    message?: string;
    statusHtml?: string;
  }> {
    const isSimulation = Boolean(options?.skipSecretCheck);
    const configuredSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (!isSimulation) {
      if (!configuredSecret) {
        return {
          ok: false,
          unauthorized: true,
          configMissing: true,
          message: "Webhook secret not configured",
        };
      }
      if (
        !secretTokenHeader ||
        !timingSafeEqualStrings(secretTokenHeader, configuredSecret)
      ) {
        return {
          ok: false,
          unauthorized: true,
          message: "Invalid webhook secret token",
        };
      }
    }

    const botToken = isSimulation ? null : getBotToken();

    if (update.callback_query) {
      const cq = update.callback_query;
      const data = (cq.data ?? "").trim();
      const fromId = String(cq.from.id);
      const chatType = cq.message?.chat?.type;
      const isSimulatedCallback =
        isSimulation || (cq.id?.startsWith("sim_") ?? false);

      const answerSafe = async (text: string) => {
        if (!botToken || !cq.id || isSimulatedCallback) return;
        try {
          await callTelegramApi(botToken, "answerCallbackQuery", {
            callback_query_id: cq.id,
            text: text.slice(0, 200),
          });
        } catch {
          // No interrumpir confirmacion en DB
        }
      };

      if (chatType && chatType !== "private") {
        await answerSafe("Este bot solo funciona en chats privados.");
        return {
          ok: true,
          action: "unauthorized_chat",
          message: "Chats grupales o canales no permitidos.",
          statusHtml:
            "Este bot funciona únicamente en chats privados.",
        };
      }

      const senderRec = await this.resolveRecipientByChat(fromId);

      if (!senderRec) {
        const restrictedHtml =
          "Tu cuenta no está autorizada en este sistema.";
        await answerSafe("Tu cuenta no está autorizada en este sistema.");
        return {
          ok: true,
          action: "unauthorized_chat",
          message:
            "Chat ID no registrado o inactivo en telegram_recipients.",
          statusHtml: restrictedHtml,
        };
      }

      const isAdminSender = isAdminTelegramRole(senderRec.role);
      const actorDisplay = `${senderRec.full_name} (${isAdminSender ? "Admin Telegram" : "Paciente Telegram"})`;

      const parts = data.split(":");
      const prefix = parts[0] ?? "";

      const editCurrentMessageSafe = async (
        text: string,
        replyMarkup?: InlineKeyboardMarkup
      ) => {
        if (
          !botToken ||
          isSimulatedCallback ||
          cq.message?.chat?.id === undefined ||
          !cq.message?.message_id
        ) {
          return;
        }
        await editTelegramMessageSafe(
          botToken,
          cq.message.chat.id,
          cq.message.message_id,
          text,
          replyMarkup
        );
      };

      if (prefix === "ack_cluster" && parts[1] && parts[2]) {
        const clusterId = parts[1];
        const dateStr = parts[2];

        if (!UUID_REGEX.test(clusterId) || !DATE_STR_REGEX.test(dateStr)) {
          await answerSafe("Identificador de bloque inválido.");
          return {
            ok: true,
            action: "ignored",
            message: "Identificador de bloque o fecha invalido.",
          };
        }

        const { DoseClusteringService } = await import(
          "./dose-clustering.service"
        );
        const result = await DoseClusteringService.confirmClusterIntake(
          clusterId,
          dateStr,
          actorDisplay,
          { origin: "TELEGRAM" }
        );

        await query(
          `UPDATE notification_queue
           SET status = 'ACKNOWLEDGED',
               acknowledged_at = NOW(),
               acknowledged_by_chat_id = $3
           WHERE (
             (source_type = 'MEDICATION_INTAKE' AND source_id = $1::uuid AND idempotency_key = $2)
             OR idempotency_key = $5
             OR callback_action_payload = $4
           )
             AND status != 'ACKNOWLEDGED'`,
          [
            clusterId,
            `CLUSTER_${clusterId}_${dateStr}`,
            fromId,
            data,
            `MISSED_CLUSTER_${clusterId}_${dateStr}`,
          ]
        );

        const hhmm = formatLocalHHMM();
        const clusterState = await this.getClusterStateForDate(
          clusterId,
          dateStr
        );
        const statusHtml = clusterState
          ? this.formatClusterStateHtml(
              clusterState.label,
              clusterState.timeHHMM,
              clusterState.items,
              `Confirmado a las ${hhmm}.`
            )
          : `${escapeHtml(
              cq.message?.text ?? "Medicamentos"
            )}\n\nConfirmado a las ${hhmm}.`;

        await query(
          `UPDATE notification_queue
           SET message = $2
           WHERE source_type = 'MEDICATION_INTAKE'
             AND source_id = $1::uuid
             AND idempotency_key = $3`,
          [clusterId, statusHtml, `CLUSTER_${clusterId}_${dateStr}`]
        );

        await editCurrentMessageSafe(statusHtml, { inline_keyboard: [] });
        await answerSafe("Bloque confirmado.");
        return {
          ok: true,
          action: "ack_cluster",
          message: `Bloque ${clusterId} (${dateStr}) confirmado (${result.updatedCount} tomas actualizadas).`,
          statusHtml,
        };
      }

      if (prefix === "ack_log" && parts[1]) {
        const intakeLogId = parts[1];
        if (!UUID_REGEX.test(intakeLogId)) {
          await answerSafe("Identificador de toma inválido.");
          return {
            ok: true,
            action: "ignored",
            message: "Identificador de toma invalido.",
          };
        }

        const updateRes = await query<{
          cluster_id: string | null;
          date_str: string;
        }>(
          `UPDATE intake_logs
           SET status = 'TAKEN',
               taken_at = NOW(),
               recorded_by = $2
           WHERE id = $1::uuid
             AND status = 'PENDING'
           RETURNING cluster_id, (scheduled_for AT TIME ZONE 'America/Mexico_City')::date::text AS date_str`,
          [intakeLogId, actorDisplay]
        );

        const wasNewlyTaken = updateRes.rows.length > 0;
        let logMeta = updateRes.rows[0];

        if (!logMeta) {
          const existingRes = await query<{
            cluster_id: string | null;
            date_str: string;
          }>(
            `SELECT cluster_id, (scheduled_for AT TIME ZONE 'America/Mexico_City')::date::text AS date_str
             FROM intake_logs
             WHERE id = $1::uuid
             LIMIT 1`,
            [intakeLogId]
          );
          logMeta = existingRes.rows[0];
        }

        if (!logMeta) {
          await answerSafe("No se encontró ese registro de toma.");
          return {
            ok: true,
            action: "ignored",
            message: "Registro de toma no encontrado.",
          };
        }

        if (!logMeta.cluster_id) {
          const hhmm = formatLocalHHMM();
          const statusHtml = cq.message?.text
            ? `${escapeHtml(cq.message.text)}\n\nConfirmado a las ${hhmm}.`
            : `<b>Toma confirmada</b>\n\nConfirmado a las ${hhmm}.`;
          await query(
            `UPDATE notification_queue
             SET status = 'ACKNOWLEDGED',
                 acknowledged_at = NOW(),
                 acknowledged_by_chat_id = $3
             WHERE idempotency_key IN ($1, $2)
               AND status != 'ACKNOWLEDGED'`,
            [
              `LOG_${intakeLogId}_${logMeta.date_str}`,
              `MISSED_LOG_${intakeLogId}_${logMeta.date_str}`,
              fromId,
            ]
          );
          await editCurrentMessageSafe(statusHtml, { inline_keyboard: [] });
          await answerSafe(
            wasNewlyTaken
              ? "Toma confirmada."
              : "Esa toma ya estaba registrada."
          );
          return {
            ok: true,
            action: "ack_log_completed",
            message: `Toma ${intakeLogId} confirmada.`,
            statusHtml,
          };
        }

        const clusterId = logMeta.cluster_id;
        const dateStr = logMeta.date_str;
        const idempotencyKey = `CLUSTER_${clusterId}_${dateStr}`;

        const [clusterState, notifRes] = await Promise.all([
          this.getClusterStateForDate(clusterId, dateStr),
          query<{ id: string }>(
            `SELECT id
             FROM notification_queue
             WHERE source_type = 'MEDICATION_INTAKE'
               AND source_id = $1::uuid
               AND idempotency_key = $2
             LIMIT 1`,
            [clusterId, idempotencyKey]
          ),
        ]);

        if (!clusterState) {
          await answerSafe("Bloque de tomas actualizado.");
          return {
            ok: true,
            action: "ignored",
            message: "No se encontraron tomas asociadas al bloque.",
          };
        }

        const notifId = notifRes.rows[0]?.id ?? clusterId;

        if (clusterState.pendingItems.length > 0) {
          const footerStatus =
            clusterState.takenCount > 0
              ? `Confirmado parcialmente (${clusterState.takenCount}/${clusterState.totalCount}).`
              : "";

          const statusHtml = this.formatClusterStateHtml(
            clusterState.label,
            clusterState.timeHHMM,
            clusterState.items,
            footerStatus
          );
          const replyMarkup = this.buildClusterInlineKeyboard(
            notifId,
            clusterId,
            dateStr,
            clusterState.pendingItems
          );

          if (notifRes.rows[0]?.id) {
            await query(
              `UPDATE notification_queue
               SET message = $2
               WHERE id = $1::uuid`,
              [notifRes.rows[0].id, statusHtml]
            );
          }

          await editCurrentMessageSafe(statusHtml, replyMarkup);
          await answerSafe(
            wasNewlyTaken
              ? "Toma confirmada. Quedan tomas pendientes en el bloque."
              : "Esa toma ya estaba registrada."
          );

          return {
            ok: true,
            action: "ack_log_partial",
            message: `Toma ${intakeLogId} confirmada (${clusterState.takenCount}/${clusterState.totalCount}).`,
            statusHtml,
          };
        }

        const hhmm = formatLocalHHMM();
        const statusHtml = this.formatClusterStateHtml(
          clusterState.label,
          clusterState.timeHHMM,
          clusterState.items,
          `Confirmado a las ${hhmm}.`
        );

        await query(
          `UPDATE notification_queue
           SET status = 'ACKNOWLEDGED',
               acknowledged_at = NOW(),
               acknowledged_by_chat_id = $3,
               message = CASE WHEN idempotency_key = $2 THEN $4 ELSE message END
           WHERE idempotency_key IN ($2, $5)`,
          [
            clusterId,
            idempotencyKey,
            fromId,
            statusHtml,
            `MISSED_CLUSTER_${clusterId}_${dateStr}`,
          ]
        );

        await editCurrentMessageSafe(statusHtml, { inline_keyboard: [] });
        await answerSafe("Bloque confirmado.");

        return {
          ok: true,
          action: "ack_log_completed",
          message: `Bloque ${clusterId} completado (${clusterState.totalCount}/${clusterState.totalCount}).`,
          statusHtml,
        };
      }

      if (prefix === "weight_prompt") {
        const targetChatId = cq.message?.chat?.id ?? fromId;
        await answerSafe("Escribe tu peso en el chat.");
        const prompt = await this.sendWeightPrompt(
          botToken,
          targetChatId,
          WEIGHT_PROMPT_TEXT
        );
        return {
          ok: true,
          action: "weight_prompt",
          message: "Prompt de peso enviado.",
          statusHtml: prompt.text,
        };
      }

      if (prefix === "restock_sel" && parts[1]) {
        const medId = parts[1];
        if (!UUID_REGEX.test(medId)) {
          await answerSafe("Identificador de medicamento inválido.");
          return {
            ok: true,
            action: "ignored",
            message: "Identificador de medicamento invalido.",
          };
        }

        const medRes = await query<{
          id: string;
          name: string;
          presentation: string;
          units_per_package: number | null;
          current_stock: number | null;
          days_of_supply_remaining: number | null;
        }>(
          `SELECT
             id, name, presentation,
             units_per_package::float8 AS units_per_package,
             current_stock::float8 AS current_stock,
             days_of_supply_remaining::float8 AS days_of_supply_remaining
           FROM medications
           WHERE id = $1::uuid
           LIMIT 1`,
          [medId]
        );

        const med = medRes.rows[0];
        if (!med) {
          await answerSafe("Medicamento no encontrado.");
          return {
            ok: true,
            action: "ignored",
            message: "Medicamento no encontrado.",
          };
        }

        const pkg = Math.max(1, Math.round(Number(med.units_per_package ?? 30) || 30));
        const stockText =
          med.current_stock === null
            ? "sin stock registrado"
            : formatHumanDose(med.current_stock, med.presentation);
        const daysText =
          med.days_of_supply_remaining === null
            ? "pendiente"
            : `${med.days_of_supply_remaining} días`;

        const statusHtml = [
          `<b>Restock: ${escapeHtml(med.name)}</b>`,
          "",
          `Stock actual: ${escapeHtml(stockText)}`,
          `Cobertura estimada: ${escapeHtml(daysText)}`,
          "",
          "Elige cuántas unidades quieres agregar:",
        ].join("\n");

        const replyMarkup = this.buildRestockInlineKeyboard(med.id, pkg);

        if (cq.message?.chat?.id !== undefined && cq.message?.message_id) {
          await editCurrentMessageSafe(statusHtml, replyMarkup);
        } else if (!isSimulatedCallback) {
          const fallbackChatId = cq.message?.chat?.id ?? fromId;
          await sendTelegramMessageSafe(
            botToken,
            fallbackChatId,
            statusHtml,
            replyMarkup
          );
        }

        await answerSafe(`Opciones de restock para ${med.name}.`);
        return {
          ok: true,
          action: "restock_sel",
          message: `Opciones de restock mostradas para ${med.name}.`,
          statusHtml,
        };
      }

      if (prefix === "restock_add" && parts[1] && parts[2]) {
        const medId = parts[1];
        const qty = Number(parts[2]);

        if (
          !UUID_REGEX.test(medId) ||
          !Number.isFinite(qty) ||
          qty <= 0 ||
          qty > 10000
        ) {
          await answerSafe("Cantidad de restock inválida.");
          return {
            ok: true,
            action: "ignored",
            message: "Parametros de restock invalidos.",
          };
        }

        const restockIdempKey =
          cq.message?.chat?.id !== undefined &&
          cq.message?.message_id !== undefined
            ? `tg_restock:${cq.message.chat.id}:${cq.message.message_id}:${medId}:${qty}`
            : `tg_restock_cq:${cq.id}`;

        const { DoseClusteringService } = await import(
          "./dose-clustering.service"
        );
        const updatedMed = await DoseClusteringService.restockMedication(
          medId,
          qty,
          actorDisplay,
          {
            origin: "TELEGRAM",
            role: isAdminSender ? "ADMIN" : "PATIENT",
            idempotencyKey: restockIdempKey,
          }
        );
        safeRevalidateHome();

        const statusHtml = `Listo. Se agregaron ${qty} unidades a ${escapeHtml(updatedMed.name)}. Stock actual: ${updatedMed.current_stock} unidades.`;

        await editCurrentMessageSafe(statusHtml, { inline_keyboard: [] });
        await answerSafe(
          `Se agregaron ${qty} unidades a ${updatedMed.name}.`
        );
        return {
          ok: true,
          action: "restock_add",
          message: `Restock registrado: +${qty} unidades en ${updatedMed.name} (stock actual: ${updatedMed.current_stock}).`,
          statusHtml,
        };
      }

      if (prefix === "snooze" && parts[1]) {
        const notifId = parts[1];
        const minsParsed = Number(parts[2] ?? "15");
        const mins =
          Number.isFinite(minsParsed) && minsParsed > 0
            ? Math.min(1440, Math.round(minsParsed))
            : 15;

        if (!UUID_REGEX.test(notifId)) {
          await answerSafe("Identificador inválido.");
          return {
            ok: true,
            action: "ignored",
            message: "Identificador de notificacion invalido.",
          };
        }

        const snoozeRes = await query<{ id: string }>(
          `UPDATE notification_queue
           SET trigger_at = NOW() + ($2 || ' minutes')::INTERVAL,
               status = 'QUEUED'
           WHERE id = $1::uuid
             AND status IN ('QUEUED', 'SENT')
             AND ($3::boolean OR source_type = 'MEDICATION_INTAKE')
           RETURNING id`,
          [notifId, String(mins), isAdminSender]
        );

        if (snoozeRes.rows.length === 0) {
          await answerSafe(
            "Esta acción no está disponible o el recordatorio ya fue atendido."
          );
          return {
            ok: true,
            action: "unauthorized_action",
            message:
              "snooze denegado o notificacion ya confirmada.",
          };
        }

        const snoozedText = cq.message?.text
          ? `${escapeHtml(cq.message.text)}\n\nPospuesto ${mins} minutos.`
          : `Pospuesto ${mins} minutos.`;
        await editCurrentMessageSafe(snoozedText, { inline_keyboard: [] });
        await answerSafe(`Recordatorio pospuesto ${mins} minutos.`);
        return {
          ok: true,
          action: "snooze",
          message: `Notificacion ${notifId} reprogramada +${mins} minutos.`,
          statusHtml: snoozedText,
        };
      }

      if (prefix === "ack_restock" && parts[1]) {
        if (!isAdminSender) {
          await answerSafe(
            "Esta acción no está disponible en este chat."
          );
          return {
            ok: true,
            action: "unauthorized_action",
            message: "ack_restock requiere rol ADMIN.",
          };
        }

        const medId = parts[1];
        if (UUID_REGEX.test(medId)) {
          await query(
            `UPDATE notification_queue
             SET status = 'ACKNOWLEDGED',
                 acknowledged_at = NOW(),
                 acknowledged_by_chat_id = $2
             WHERE source_type = 'RESTOCK_ALERT'
               AND source_id = $1::uuid
               AND status != 'ACKNOWLEDGED'`,
            [medId, fromId]
          );
        }

        await answerSafe("Alerta de restock atendida.");
        return {
          ok: true,
          action: "ack_restock",
          message: `Alertas de restock para ${medId} marcadas como ACKNOWLEDGED.`,
        };
      }

      if (
        (prefix === "ack_notif" ||
          prefix === "ack_missed" ||
          prefix === "ack_report" ||
          prefix === "ack_change") &&
        parts[1]
      ) {
        if (
          (prefix === "ack_missed" ||
            prefix === "ack_report" ||
            prefix === "ack_change") &&
          !isAdminSender
        ) {
          await answerSafe(
            "Esta acción no está disponible en este chat."
          );
          return {
            ok: true,
            action: "unauthorized_action",
            message: `${prefix} requiere rol ADMIN.`,
          };
        }

        const sourceOrId = parts[1];
        let ackUpdatedCount = 0;
        if (prefix === "ack_notif" && UUID_REGEX.test(sourceOrId)) {
          const ackRes = await query<{ id: string }>(
            `UPDATE notification_queue
             SET status = 'ACKNOWLEDGED',
                 acknowledged_at = NOW(),
                 acknowledged_by_chat_id = $3
             WHERE (id = $1::uuid OR callback_action_payload = $2)
               AND ($4::boolean OR source_type IN ('MEDICATION_INTAKE', 'CLINICAL_EVENT', 'WEIGHT_REMINDER'))
               AND status != 'ACKNOWLEDGED'
             RETURNING id`,
            [sourceOrId, data, fromId, isAdminSender]
          );
          ackUpdatedCount = ackRes.rows.length;
        } else if (prefix === "ack_notif") {
          const ackRes = await query<{ id: string }>(
            `UPDATE notification_queue
             SET status = 'ACKNOWLEDGED',
                 acknowledged_at = NOW(),
                 acknowledged_by_chat_id = $2
             WHERE callback_action_payload = $1
               AND ($3::boolean OR source_type IN ('MEDICATION_INTAKE', 'CLINICAL_EVENT', 'WEIGHT_REMINDER'))
               AND status != 'ACKNOWLEDGED'
             RETURNING id`,
            [data, fromId, isAdminSender]
          );
          ackUpdatedCount = ackRes.rows.length;
        } else {
          await query(
            `UPDATE notification_queue
             SET status = 'ACKNOWLEDGED',
                 acknowledged_at = NOW(),
                 acknowledged_by_chat_id = $2
             WHERE callback_action_payload = $1
               AND status != 'ACKNOWLEDGED'`,
            [data, fromId]
          );
        }

        if (prefix === "ack_notif" && !isAdminSender && ackUpdatedCount === 0) {
          const restrictedRes = UUID_REGEX.test(sourceOrId)
            ? await query<{ id: string }>(
                `SELECT id
                 FROM notification_queue
                 WHERE (id = $1::uuid OR callback_action_payload = $2)
                   AND source_type NOT IN ('MEDICATION_INTAKE', 'CLINICAL_EVENT', 'WEIGHT_REMINDER')
                 LIMIT 1`,
                [sourceOrId, data]
              )
            : await query<{ id: string }>(
                `SELECT id
                 FROM notification_queue
                 WHERE callback_action_payload = $1
                   AND source_type NOT IN ('MEDICATION_INTAKE', 'CLINICAL_EVENT', 'WEIGHT_REMINDER')
                 LIMIT 1`,
                [data]
              );
          if (restrictedRes.rows.length > 0) {
            await answerSafe(
              "Esta acción no está disponible en este chat."
            );
            return {
              ok: true,
              action: "unauthorized_action",
              message:
                "ack_notif sobre alertas administrativas requiere rol ADMIN.",
            };
          }
        }

        if (prefix === "ack_change" && UUID_REGEX.test(parts[1]) && isAdminSender) {
          await query(
            `UPDATE medication_versions
             SET reviewed_by_admin = TRUE,
                 reviewed_at = COALESCE(reviewed_at, NOW())
             WHERE id = $1::uuid`,
            [parts[1]]
          );
        }

        await answerSafe("Confirmado.");
        return {
          ok: true,
          action: "ack_notif",
          message: `Notificacion (${data}) marcada como ACKNOWLEDGED.`,
        };
      }

      await answerSafe("Acción procesada.");
      return {
        ok: true,
        action: "ignored",
        message: "Callback sin accion reconocida.",
      };
    }

    const msgText = update.message?.text?.trim() ?? "";
    const chatId = update.message?.chat?.id;
    const msgChatType = update.message?.chat?.type;
    const fromId = update.message?.from?.id ?? chatId;
    const replyToText = update.message?.reply_to_message?.text;

    if (chatId !== undefined && msgText) {
      if (msgChatType && msgChatType !== "private") {
        return {
          ok: true,
          action: "unauthorized_chat",
          message: "Chats grupales o canales no permitidos.",
          statusHtml:
            "Este bot funciona únicamente en chats privados.",
        };
      }

      const senderRec =
        fromId !== undefined
          ? await this.resolveRecipientByChat(String(fromId))
          : null;

      const normalizedCmd =
        msgText.split(/\s+/)[0]?.split("@")[0]?.toLowerCase() ?? "";
      const normalizedBtn = normalizeTelegramButtonText(msgText);

      if (!senderRec) {
        const statusHtml =
          normalizedCmd === "/start"
            ? `Este bot es privado y tu chat no está autorizado.\nTu ID de chat es: <code>${escapeHtml(String(chatId))}</code>.\nComparte este número con quien administra el sistema para habilitar el acceso.`
            : "Tu cuenta no está autorizada en este sistema.";

        await sendTelegramMessageSafe(botToken, chatId, statusHtml);
        return {
          ok: true,
          action: "unauthorized_chat",
          message:
            normalizedCmd === "/start"
              ? `ID de chat ${chatId} informado al remitente no autorizado.`
              : `Chat ID ${chatId} rechazado.`,
          statusHtml,
        };
      }

      const isAdminSender = isAdminTelegramRole(senderRec.role);
      const actorDisplay = `${senderRec.full_name} (${isAdminSender ? "Admin Telegram" : "Paciente Telegram"})`;
      const defaultKeyboard = isAdminSender
        ? ADMIN_PERSISTENT_KEYBOARD
        : PATIENT_PERSISTENT_KEYBOARD;

      const patientMenuHtml = [
        "<b>Seguimiento médico</b>",
        "",
        "Usa los botones de abajo para consultar tus tomas de hoy, registrar tu peso, revisar tus citas o actualizar tu inventario.",
      ].join("\n");

      const handleWeightSubmission = async (rawWeightText: string) => {
        const parsedWeight = parseWeightInput(rawWeightText);
        if (parsedWeight === null) {
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            WEIGHT_INVALID_TEXT,
            defaultKeyboard
          );
          return {
            ok: true,
            action: "weight_invalid",
            message: "Valor de peso invalido.",
            statusHtml: WEIGHT_INVALID_TEXT,
          };
        }

        const { PatientDossierService } = await import(
          "./patient-dossier.service"
        );
        await PatientDossierService.upsertDailyWeight({
          weight_kg: parsedWeight,
          recorded_by: actorDisplay,
        });

        await query(
          `UPDATE notification_queue
           SET status = 'ACKNOWLEDGED',
               acknowledged_at = NOW(),
               acknowledged_by_chat_id = $1
           WHERE source_type = 'WEIGHT_REMINDER'
             AND status = 'SENT'`,
          [String(fromId)]
        );

        const formattedWeight = String(Number(parsedWeight.toFixed(2)));
        const confirmHtml = `Listo. Se registró tu peso de hoy: ${formattedWeight} kg.`;
        await sendTelegramMessageSafe(
          botToken,
          chatId,
          confirmHtml,
          defaultKeyboard
        );
        return {
          ok: true,
          action: "weight_logged",
          message: `Peso registrado: ${formattedWeight} kg.`,
          statusHtml: confirmHtml,
        };
      };

      // Flujo stateless: respuesta al ForceReply de peso
      if (isWeightPromptReply(replyToText) && !msgText.startsWith("/")) {
        const normalizedCancel = stripAccents(msgText).toLowerCase().trim();
        if (
          normalizedCancel === "cancelar" ||
          normalizedCancel === "salir" ||
          normalizedCancel === "no"
        ) {
          const cancelHtml = "Registro cancelado.";
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            cancelHtml,
            defaultKeyboard
          );
          return {
            ok: true,
            action: "weight_cancelled",
            message: "Registro de peso cancelado.",
            statusHtml: cancelHtml,
          };
        }
        return handleWeightSubmission(msgText);
      }

      if (normalizedBtn === "registrar peso" || normalizedCmd === "/peso") {
        const argText =
          normalizedCmd === "/peso"
            ? msgText.replace(/^\/peso(?:@[a-zA-Z0-9_]+)?\s*/i, "").trim()
            : "";
        if (!argText) {
          const prompt = await this.sendWeightPrompt(
            botToken,
            chatId,
            WEIGHT_PROMPT_TEXT
          );
          return {
            ok: true,
            action: "weight_prompt",
            message: "Prompt de peso enviado.",
            statusHtml: prompt.text,
          };
        }
        return handleWeightSubmission(argText);
      }

      if (normalizedCmd === "/start" || normalizedCmd === "/menu") {
        const statusHtml = isAdminSender
          ? [
              "<b>CONSOLA ADMINISTRATIVA DE SEGUIMIENTO</b>",
              "",
              "Supervisión de adherencia, reportes semanales, alertas de bloques atrasados y revisión de cambios.",
              "- <b>Estado general</b> (/estado): Resumen clínico consolidado",
              "- <b>Reporte semanal</b> (/reporte): Adherencia y comportamiento 7d",
              "- <b>Próximas citas</b> (/citas): Agenda de consultas y estudios",
              "- <b>Cambios recientes</b> (/cambios): Historial de cambios en medicinas",
              "- Comandos de apoyo al paciente: /tomas, /restock y /peso",
            ].join("\n")
          : patientMenuHtml;

        await sendTelegramMessageSafe(
          botToken,
          chatId,
          statusHtml,
          defaultKeyboard
        );

        return {
          ok: true,
          action: "menu",
          message: isAdminSender
            ? "Teclado administrativo enviado."
            : "Teclado de paciente enviado.",
          statusHtml,
        };
      }

      // Comandos exclusivos de Administrador (para Paciente, responde menu normal sin revelar funciones)
      if (normalizedBtn === "reporte semanal" || normalizedCmd === "/reporte") {
        if (!isAdminSender) {
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            patientMenuHtml,
            PATIENT_PERSISTENT_KEYBOARD
          );
          return {
            ok: true,
            action: "menu",
            message: "Opciones de paciente mostradas.",
            statusHtml: patientMenuHtml,
          };
        }

        const statusHtml = await this.generateWeeklyBehaviorReportHtml();
        await sendTelegramMessageSafe(
          botToken,
          chatId,
          statusHtml,
          ADMIN_PERSISTENT_KEYBOARD
        );
        return {
          ok: true,
          action: "weekly_report",
          message: "Reporte semanal de comportamiento 7d generado.",
          statusHtml,
        };
      }

      if (normalizedBtn === "cambios recientes" || normalizedCmd === "/cambios") {
        if (!isAdminSender) {
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            patientMenuHtml,
            PATIENT_PERSISTENT_KEYBOARD
          );
          return {
            ok: true,
            action: "menu",
            message: "Opciones de paciente mostradas.",
            statusHtml: patientMenuHtml,
          };
        }

        const statusHtml = await this.generateRecentChangesHtml();
        await sendTelegramMessageSafe(
          botToken,
          chatId,
          statusHtml,
          ADMIN_PERSISTENT_KEYBOARD
        );
        return {
          ok: true,
          action: "recent_changes",
          message: "Historial de versiones en medicamentos enviado.",
          statusHtml,
        };
      }

      if (normalizedBtn === "tomas de hoy" || normalizedCmd === "/tomas") {
        const todayStr = getClinicalDateParts("America/Mexico_City").dateStr;
        const { DoseClusteringService } = await import(
          "./dose-clustering.service"
        );
        await DoseClusteringService.generateDailyIntakeLogsAndAlerts(todayStr);

        const logsRes = await query<{
          intake_log_id: string;
          cluster_id: string;
          cluster_label: string;
          anchor_time: string;
          med_name: string;
          quantity_deducted: number;
          presentation: string;
          intake_rule: IntakeConstraint;
          status: IntakeStatus;
        }>(
          `SELECT
             il.id AS intake_log_id,
             il.cluster_id,
             ic.label AS cluster_label,
             ic.anchor_time::text AS anchor_time,
             m.name AS med_name,
             il.quantity_deducted::float8 AS quantity_deducted,
             m.presentation,
             m.intake_rule,
             il.status
           FROM intake_logs il
           JOIN intake_clusters ic ON ic.id = il.cluster_id
           JOIN medications m ON m.id = il.medication_id
           WHERE il.scheduled_date_local = $1::date
             AND il.cluster_id IS NOT NULL
           ORDER BY ic.anchor_time ASC, m.name ASC`,
          [todayStr]
        );

        const clusterMap = new Map<
          string,
          {
            clusterId: string;
            label: string;
            anchorTime: string;
            items: ClusterStateItem[];
            pendingItems: ClusterPendingItem[];
            takenCount: number;
          }
        >();

        for (const row of logsRes.rows) {
          const entry = clusterMap.get(row.cluster_id) ?? {
            clusterId: row.cluster_id,
            label: row.cluster_label,
            anchorTime: row.anchor_time,
            items: [],
            pendingItems: [],
            takenCount: 0,
          };
          entry.items.push({
            name: row.med_name,
            quantity: row.quantity_deducted,
            presentation: row.presentation,
            intake_rule: row.intake_rule,
            dose: formatHumanDose(row.quantity_deducted, row.presentation),
            ruleLabel: row.intake_rule,
            status: row.status,
          });
          if (row.status === "PENDING") {
            entry.pendingItems.push({
              intake_log_id: row.intake_log_id,
              medication_name: row.med_name,
            });
          }
          if (row.status === "TAKEN") {
            entry.takenCount += 1;
          }
          clusterMap.set(row.cluster_id, entry);
        }

        const unclusteredRes = await query<{
          intake_log_id: string;
          med_name: string;
          quantity_deducted: number;
          presentation: string;
          intake_rule: IntakeConstraint;
          scheduled_time: string;
        }>(
          `SELECT
             il.id AS intake_log_id,
             m.name AS med_name,
             il.quantity_deducted::float8 AS quantity_deducted,
             m.presentation,
             m.intake_rule,
             COALESCE(ms.effective_clustered_time::text, (il.scheduled_for AT TIME ZONE 'America/Mexico_City')::time::text) AS scheduled_time
           FROM intake_logs il
           JOIN medications m ON m.id = il.medication_id
           LEFT JOIN medication_schedules ms ON ms.id = il.schedule_id
           WHERE il.scheduled_date_local = $1::date
             AND il.cluster_id IS NULL
             AND il.status = 'PENDING'
             AND m.is_active = TRUE
           ORDER BY scheduled_time ASC, m.name ASC`,
          [todayStr]
        );

        const pendingClusters = Array.from(clusterMap.values()).filter(
          (c) => c.pendingItems.length > 0
        );

        if (pendingClusters.length === 0 && unclusteredRes.rows.length === 0) {
          const statusHtml = "Todas tus tomas de hoy ya están confirmadas.";
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            statusHtml,
            defaultKeyboard
          );
          return {
            ok: true,
            action: "tomas_hoy",
            message: statusHtml,
            statusHtml,
          };
        }

        const blocksHtml: string[] = [];
        let simOffset = 0;

        if (unclusteredRes.rows.length > 0) {
          const dedicatedHtml = this.formatClusterStateHtml(
            unclusteredRes.rows.length === 1
              ? "Medicamento individual"
              : "Medicamentos",
            unclusteredRes.rows[0].scheduled_time.slice(0, 5),
            unclusteredRes.rows.map((r) => ({
              name:
                unclusteredRes.rows.length === 1
                  ? r.med_name
                  : `${r.med_name} (${r.scheduled_time.slice(0, 5)})`,
              dose: formatHumanDose(r.quantity_deducted, r.presentation),
              ruleLabel: r.intake_rule,
              status: "PENDING",
            }))
          );
          const dedicatedMarkup: InlineKeyboardMarkup = {
            inline_keyboard: unclusteredRes.rows.map((r) => [
              {
                text: `Confirmar: ${r.med_name.slice(0, 26)}`,
                callback_data: truncateCallbackData(`ack_log:${r.intake_log_id}`),
              },
            ]),
          };
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            dedicatedHtml,
            dedicatedMarkup,
            simOffset
          );
          simOffset += 1;
          blocksHtml.push(dedicatedHtml);
        }

        for (const cluster of pendingClusters) {
          const timeHHMM = cluster.anchorTime.slice(0, 5);
          const footerStatus =
            cluster.takenCount > 0
              ? `Confirmado parcialmente (${cluster.takenCount}/${cluster.items.length}).`
              : "";

          const blockHtml = this.formatClusterStateHtml(
            cluster.label,
            timeHHMM,
            cluster.items,
            footerStatus
          );

          const idempotencyKey = `CLUSTER_${cluster.clusterId}_${todayStr}`;
          const callbackPayload = truncateCallbackData(
            `ack_cluster:${cluster.clusterId}:${todayStr}`
          );
          const triggerLocalStr = `${todayStr} ${cluster.anchorTime}`;

          let replyMarkup: InlineKeyboardMarkup | undefined;

          if (!isSimulation) {
            const upsertRes = await query<{
              id: string;
              telegram_message_ids: unknown;
            }>(
              `INSERT INTO notification_queue (
                 source_type, source_id, stage, trigger_at, status,
                 title, message, callback_action_payload, idempotency_key
               ) VALUES (
                 'MEDICATION_INTAKE', $1::uuid, 'EXACT_TIME',
                 (($2::text)::timestamp AT TIME ZONE 'America/Mexico_City'),
                 'SENT', $3, $4, $5, $6
               )
               ON CONFLICT (idempotency_key) DO UPDATE
               SET message = EXCLUDED.message,
                   status = CASE
                     WHEN notification_queue.status = 'ACKNOWLEDGED' THEN 'SENT'
                     ELSE notification_queue.status
                   END
               RETURNING id, telegram_message_ids`,
              [
                cluster.clusterId,
                triggerLocalStr,
                `Medicamentos de las ${timeHHMM}`,
                blockHtml,
                callbackPayload,
                idempotencyKey,
              ]
            );

            const notifRow = upsertRes.rows[0];
            replyMarkup = this.buildClusterInlineKeyboard(
              notifRow.id,
              cluster.clusterId,
              todayStr,
              cluster.pendingItems
            );

            const sentRef = await sendTelegramMessageSafe(
              botToken,
              chatId,
              blockHtml,
              replyMarkup,
              simOffset
            );
            simOffset += 1;

            if (sentRef) {
              const mergedRefs = mergeDeliveredMessageRefs(
                parseDeliveredMessageRefs(notifRow.telegram_message_ids),
                [sentRef]
              );
              await query(
                `UPDATE notification_queue
                 SET telegram_message_ids = $2::jsonb,
                     sent_at = COALESCE(sent_at, NOW())
                 WHERE id = $1::uuid`,
                [notifRow.id, JSON.stringify(mergedRefs)]
              );
            }
          } else {
            simOffset += 1;
          }

          blocksHtml.push(blockHtml);
        }

        const statusHtml = blocksHtml.join("\n\n");
        return {
          ok: true,
          action: "tomas_hoy",
          message: `${pendingClusters.length} bloque(s) pendientes enviados.`,
          statusHtml,
        };
      }

      if (normalizedBtn === "registrar restock" || normalizedCmd === "/restock") {
        const medsRes = await query<{
          id: string;
          name: string;
          presentation: string;
          current_stock: number | null;
          days_of_supply_remaining: number | null;
        }>(
          `SELECT
             id,
             name,
             presentation,
             current_stock::float8 AS current_stock,
             days_of_supply_remaining::float8 AS days_of_supply_remaining
           FROM medications
           WHERE is_active = TRUE
           ORDER BY days_of_supply_remaining ASC NULLS FIRST, name ASC`
        );

        if (medsRes.rows.length === 0) {
          const statusHtml = "No hay medicamentos activos registrados.";
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            statusHtml,
            defaultKeyboard
          );
          return {
            ok: true,
            action: "restock_menu",
            message: statusHtml,
            statusHtml,
          };
        }

        const lines = [
          "<b>Registrar restock</b>",
          "",
          "Elige el medicamento al que deseas agregar unidades:",
        ];
        const statusHtml = lines.join("\n");

        const inlineKeyboard: InlineKeyboardMarkup = {
          inline_keyboard: medsRes.rows.map((m) => [
            {
              text:
                m.current_stock === null
                  ? `${m.name.slice(0, 26)} (sin stock)`
                  : `${m.name.slice(0, 26)} (${m.current_stock} u.)`,
              callback_data: truncateCallbackData(`restock_sel:${m.id}`),
            },
          ]),
        };

        await sendTelegramMessageSafe(
          botToken,
          chatId,
          statusHtml,
          inlineKeyboard
        );

        return {
          ok: true,
          action: "restock_menu",
          message: `Menú de restock enviado (${medsRes.rows.length} medicamentos).`,
          statusHtml,
        };
      }

      if (normalizedBtn === "proximas citas" || normalizedCmd === "/citas") {
        type CitaRow = {
          id: string;
          title: string;
          category: EventCategory;
          specialist_or_center: string | null;
          location_address: string | null;
          event_datetime_local: string;
          date_is_estimated: boolean;
          preparation_instructions: string | null;
          is_past: boolean;
        };

        const eventsRes = await query<CitaRow>(
          `SELECT
             id, title, category, specialist_or_center, location_address,
             TO_CHAR(event_datetime AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') AS event_datetime_local,
             date_is_estimated,
             preparation_instructions,
             (event_datetime < NOW()) AS is_past
           FROM clinical_events
           WHERE is_completed = FALSE
           ORDER BY
             CASE WHEN event_datetime < NOW() THEN 1 ELSE 0 END ASC,
             event_datetime ASC
           LIMIT 15`
        );

        const formatEventLines = (evt: CitaRow): string[] => {
          const dt = evt.event_datetime_local;
          const spec = evt.specialist_or_center
            ? ` (${escapeHtml(evt.specialist_or_center)})`
            : "";
          const flag = evt.date_is_estimated ? " (fecha estimada)" : "";
          const itemLines = [
            `- ${escapeHtml(evt.title)}: ${escapeHtml(dt)}${spec}${flag}`,
          ];
          if (evt.location_address) {
            itemLines.push(`  Dirección: ${escapeHtml(evt.location_address)}`);
          }
          if (evt.preparation_instructions) {
            itemLines.push(
              `  Indicaciones: ${escapeHtml(evt.preparation_instructions)}`
            );
          }
          return itemLines;
        };

        const upcomingEvents = eventsRes.rows.filter((e) => !e.is_past);
        const pastEvents = eventsRes.rows.filter((e) => e.is_past);
        const lines: string[] = ["<b>Próximas citas</b>"];

        if (upcomingEvents.length === 0 && pastEvents.length === 0) {
          lines.push("", "No tienes citas ni estudios próximos registrados.");
        } else {
          if (upcomingEvents.length > 0) {
            lines.push("");
            for (const evt of upcomingEvents) {
              lines.push(...formatEventLines(evt));
            }
          } else {
            lines.push("", "No tienes citas próximas programadas.");
          }

          if (pastEvents.length > 0) {
            lines.push("", "<b>Pendientes de confirmar</b>");
            for (const evt of pastEvents) {
              lines.push(...formatEventLines(evt));
            }
          }
        }

        const statusHtml = lines.join("\n");
        await sendTelegramMessageSafe(
          botToken,
          chatId,
          statusHtml,
          defaultKeyboard
        );

        return {
          ok: true,
          action: "citas",
          message: `Listado de ${eventsRes.rows.length} evento(s) enviado.`,
          statusHtml,
        };
      }

      if (
        normalizedBtn === "estado de inventario" ||
        normalizedBtn === "estado general" ||
        normalizedCmd === "/estado" ||
        msgText.startsWith("/estado")
      ) {
        const statusHtml = await this.generateEstadoHtml(!isAdminSender);
        await sendTelegramMessageSafe(
          botToken,
          chatId,
          statusHtml,
          defaultKeyboard
        );
        return {
          ok: true,
          action: "estado",
          message: "Resumen de estado enviado.",
          statusHtml,
        };
      }

      const unknownHtml =
        "No reconocí ese mensaje. Usa los botones de abajo para continuar.";
      await sendTelegramMessageSafe(
        botToken,
        chatId,
        unknownHtml,
        defaultKeyboard
      );
      return {
        ok: true,
        action: "unknown_text",
        message: "Texto no reconocido; teclado restaurado.",
        statusHtml: unknownHtml,
      };
    }

    return {
      ok: true,
      action: "noop",
      message: "Actualizacion de webhook recibida.",
    };
  }

  static async upsertRecipient(
    input: UpsertRecipientInput
  ): Promise<TelegramRecipient> {
    const roleClean = (input.role ?? "ADMIN").trim();
    const isAdmin = isAdminTelegramRole(roleClean);
    const res = await query<TelegramRecipientRow>(
      `INSERT INTO telegram_recipients (
         full_name, role, telegram_chat_id,
         receive_med_reminders, receive_restock_alerts,
         receive_event_reminders, receive_topic_reminders,
         receive_missed_block_alerts, receive_weekly_report, receive_change_alerts,
         is_active
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (telegram_chat_id) DO UPDATE
       SET full_name = EXCLUDED.full_name,
           role = EXCLUDED.role,
           receive_med_reminders = EXCLUDED.receive_med_reminders,
           receive_restock_alerts = EXCLUDED.receive_restock_alerts,
           receive_event_reminders = EXCLUDED.receive_event_reminders,
           receive_topic_reminders = EXCLUDED.receive_topic_reminders,
           receive_missed_block_alerts = EXCLUDED.receive_missed_block_alerts,
           receive_weekly_report = EXCLUDED.receive_weekly_report,
           receive_change_alerts = EXCLUDED.receive_change_alerts,
           is_active = EXCLUDED.is_active
       RETURNING *`,
      [
        input.full_name.trim(),
        roleClean,
        input.telegram_chat_id.trim(),
        input.receive_med_reminders ?? !isAdmin,
        input.receive_restock_alerts ?? isAdmin,
        input.receive_event_reminders ?? true,
        input.receive_topic_reminders ?? isAdmin,
        input.receive_missed_block_alerts ?? isAdmin,
        input.receive_weekly_report ?? isAdmin,
        input.receive_change_alerts ?? isAdmin,
        input.is_active ?? true,
      ]
    );
    return res.rows[0];
  }

  static async toggleRecipientField(
    recipientId: string,
    field: RecipientToggleField,
    value: boolean
  ): Promise<TelegramRecipient> {
    const column = TOGGLEABLE_COLUMNS[field];
    if (!column) {
      throw new DomainError(`Campo de permiso no permitido: ${String(field)}`);
    }
    const res = await query<TelegramRecipientRow>(
      `UPDATE telegram_recipients
       SET ${column} = $2
       WHERE id = $1::uuid
       RETURNING *`,
      [recipientId, value]
    );
    const updated = res.rows[0];
    if (!updated) {
      throw new DomainError("Destinatario de Telegram no encontrado.", 404);
    }
    return updated;
  }

  static async updateRecipient(
    recipientId: string,
    input: {
      full_name: string;
      role: string;
      telegram_chat_id: string;
      receive_med_reminders?: boolean;
      receive_restock_alerts?: boolean;
      receive_event_reminders?: boolean;
      receive_topic_reminders?: boolean;
      receive_missed_block_alerts?: boolean;
      receive_weekly_report?: boolean;
      receive_change_alerts?: boolean;
    },
    actor = "Consola Clinica Web"
  ): Promise<TelegramRecipient> {
    const roleClean = input.role.trim();
    const isAdmin = isAdminTelegramRole(roleClean);
    const res = await query<TelegramRecipientRow>(
      `UPDATE telegram_recipients
       SET full_name = $2,
           role = $3,
           telegram_chat_id = $4,
           receive_med_reminders = COALESCE($5, receive_med_reminders),
           receive_restock_alerts = CASE WHEN $12 THEN COALESCE($6, receive_restock_alerts) ELSE FALSE END,
           receive_event_reminders = COALESCE($7, receive_event_reminders),
           receive_topic_reminders = CASE WHEN $12 THEN COALESCE($8, receive_topic_reminders) ELSE FALSE END,
           receive_missed_block_alerts = CASE WHEN $12 THEN COALESCE($9, receive_missed_block_alerts) ELSE FALSE END,
           receive_weekly_report = CASE WHEN $12 THEN COALESCE($10, receive_weekly_report) ELSE FALSE END,
           receive_change_alerts = CASE WHEN $12 THEN COALESCE($11, receive_change_alerts) ELSE FALSE END
       WHERE id = $1::uuid
       RETURNING *`,
      [
        recipientId,
        input.full_name.trim(),
        roleClean,
        input.telegram_chat_id.trim(),
        input.receive_med_reminders ?? null,
        input.receive_restock_alerts ?? null,
        input.receive_event_reminders ?? null,
        input.receive_topic_reminders ?? null,
        input.receive_missed_block_alerts ?? null,
        input.receive_weekly_report ?? null,
        input.receive_change_alerts ?? null,
        isAdmin,
      ]
    );
    const updated = res.rows[0];
    if (!updated) {
      throw new DomainError("Destinatario de Telegram no encontrado.", 404);
    }
    await GovernanceAuditService.log({
      entity_type: "TELEGRAM_RECIPIENT",
      entity_id: updated.id,
      entity_label: updated.full_name,
      action: "UPDATE",
      actor,
      summary: `Destinatario "${updated.full_name}" (Chat ID ${updated.telegram_chat_id}) actualizado.`,
    });
    return updated;
  }

  static async deleteRecipient(
    recipientId: string,
    actor = "Consola Clinica Web"
  ): Promise<{ deletedId: string }> {
    const res = await query<{ id: string; full_name: string }>(
      `DELETE FROM telegram_recipients WHERE id = $1::uuid RETURNING id, full_name`,
      [recipientId]
    );
    const deleted = res.rows[0];
    if (!deleted) {
      throw new DomainError("Destinatario de Telegram no encontrado.", 404);
    }
    await GovernanceAuditService.log({
      entity_type: "TELEGRAM_RECIPIENT",
      entity_id: deleted.id,
      entity_label: deleted.full_name,
      action: "DELETE",
      actor,
      summary: `Destinatario "${deleted.full_name}" eliminado de Telegram.`,
    });
    return { deletedId: deleted.id };
  }

  static async retryNotification(
    notifId: string,
    actor = "Consola Clinica Web"
  ): Promise<{ id: string }> {
    const res = await query<{ id: string; title: string }>(
      `UPDATE notification_queue
       SET status = 'QUEUED',
           retry_count = 0,
           last_error = NULL,
           trigger_at = NOW()
       WHERE id = $1::uuid
       RETURNING id, title`,
      [notifId]
    );
    const updated = res.rows[0];
    if (!updated) {
      throw new DomainError("Notificacion no encontrada.", 404);
    }
    await GovernanceAuditService.log({
      entity_type: "NOTIFICATION",
      entity_id: updated.id,
      entity_label: updated.title,
      action: "RETRY",
      actor,
      summary: `Notificacion "${updated.title}" reencolada para envio inmediato.`,
    });
    return { id: updated.id };
  }

  static async cancelNotification(
    notifId: string,
    actor = "Consola Clinica Web"
  ): Promise<{ id: string }> {
    const res = await query<{ id: string; title: string }>(
      `UPDATE notification_queue
       SET status = 'ACKNOWLEDGED',
           acknowledged_at = NOW(),
           acknowledged_by_chat_id = 'CANCELADO_WEB'
       WHERE id = $1::uuid
       RETURNING id, title`,
      [notifId]
    );
    const updated = res.rows[0];
    if (!updated) {
      throw new DomainError("Notificacion no encontrada.", 404);
    }
    await GovernanceAuditService.log({
      entity_type: "NOTIFICATION",
      entity_id: updated.id,
      entity_label: updated.title,
      action: "CANCEL",
      actor,
      summary: `Notificacion "${updated.title}" marcada como atendida/cancelada.`,
    });
    return { id: updated.id };
  }

  static async deleteNotification(
    notifId: string,
    actor = "Consola Clinica Web"
  ): Promise<{ deletedId: string }> {
    const res = await query<{ id: string; title: string }>(
      `DELETE FROM notification_queue WHERE id = $1::uuid RETURNING id, title`,
      [notifId]
    );
    const deleted = res.rows[0];
    if (!deleted) {
      throw new DomainError("Notificacion no encontrada.", 404);
    }
    await GovernanceAuditService.log({
      entity_type: "NOTIFICATION",
      entity_id: deleted.id,
      entity_label: deleted.title,
      action: "DELETE",
      actor,
      summary: `Notificacion "${deleted.title}" eliminada de la cola.`,
    });
    return { deletedId: deleted.id };
  }

  static async purgeAcknowledgedNotifications(
    actor = "Consola Clinica Web"
  ): Promise<{ purgedCount: number }> {
    const res = await query<{ id: string }>(
      `DELETE FROM notification_queue WHERE status = 'ACKNOWLEDGED' RETURNING id`
    );
    await GovernanceAuditService.log({
      entity_type: "NOTIFICATION",
      entity_id: "BATCH",
      entity_label: "Cola de Notificaciones",
      action: "DELETE",
      actor,
      summary: `Depuracion de cola: ${res.rowCount} notificaciones confirmadas eliminadas.`,
    });
    return { purgedCount: res.rowCount };
  }

  static async testBotConnection(): Promise<{
    configured: boolean;
    ok: boolean;
    botUsername?: string;
    detail: string;
  }> {
    const token = getBotToken();
    if (!token) {
      return {
        configured: false,
        ok: false,
        detail:
          "TELEGRAM_BOT_TOKEN no configurado. Modo simulacion local activo.",
      };
    }

    try {
      const resp = await callTelegramApi<{
        username?: string;
        first_name?: string;
      }>(token, "getMe");
      return {
        configured: true,
        ok: true,
        botUsername: resp.result?.username,
        detail: "Conexion verificada con Telegram Bot API.",
      };
    } catch (err) {
      return {
        configured: true,
        ok: false,
        detail:
          err instanceof Error
            ? err.message
            : "Error al verificar conexion con Telegram Bot API.",
      };
    }
  }

  static async getWebhookInfo(): Promise<{
    configured: boolean;
    ok: boolean;
    url: string;
    pending_update_count: number;
    last_error_message: string | null;
    last_error_date: number | null;
    detail: string;
  }> {
    const token = getBotToken();
    if (!token) {
      return {
        configured: false,
        ok: false,
        url: "",
        pending_update_count: 0,
        last_error_message: null,
        last_error_date: null,
        detail:
          "TELEGRAM_BOT_TOKEN no configurado. Modo simulacion local activo.",
      };
    }

    try {
      const resp = await callTelegramApi<{
        url?: string;
        pending_update_count?: number;
        last_error_message?: string;
        last_error_date?: number;
      }>(token, "getWebhookInfo");
      const info = resp.result ?? {};
      const url = info.url?.trim() ?? "";
      return {
        configured: true,
        ok: true,
        url,
        pending_update_count: Number(info.pending_update_count ?? 0),
        last_error_message: info.last_error_message ?? null,
        last_error_date: info.last_error_date ?? null,
        detail: url
          ? "Estado real del webhook obtenido desde Telegram."
          : "Bot conectado, pero sin URL de webhook registrada todavia.",
      };
    } catch (err) {
      return {
        configured: true,
        ok: false,
        url: "",
        pending_update_count: 0,
        last_error_message:
          err instanceof Error
            ? err.message
            : "Error al consultar getWebhookInfo en Telegram.",
        last_error_date: null,
        detail:
          err instanceof Error
            ? err.message
            : "Error al consultar getWebhookInfo en Telegram.",
      };
    }
  }

  static async registerVercelWebhook(
    baseUrl?: string,
    actor = "Admin Web"
  ): Promise<{
    ok: boolean;
    simulated: boolean;
    webhook_url: string;
    secret_configured: boolean;
    detail: string;
  }> {
    const isProd =
      process.env.NODE_ENV === "production" || process.env.VERCEL === "1";

    const allowedHosts = new Set<string>();
    const envOrigins = [
      process.env.NEXT_PUBLIC_APP_URL?.trim(),
      process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim(),
      process.env.VERCEL_URL?.trim(),
    ].filter((v): v is string => Boolean(v));

    for (const rawEnv of envOrigins) {
      try {
        const parsedEnv = new URL(normalizeHttpOrigin(rawEnv));
        if (parsedEnv.hostname) {
          allowedHosts.add(parsedEnv.hostname.toLowerCase());
        }
      } catch {
        // Ignorar variable de entorno mal formada
      }
    }

    const rawCandidate =
      baseUrl?.trim() ||
      process.env.NEXT_PUBLIC_APP_URL?.trim() ||
      process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim() ||
      process.env.VERCEL_URL?.trim() ||
      (isProd ? "" : "http://localhost:3000");

    if (!rawCandidate) {
      throw new DomainError(
        "No existe URL de aplicacion configurada (NEXT_PUBLIC_APP_URL / VERCEL_PROJECT_PRODUCTION_URL)."
      );
    }

    const origin = normalizeHttpOrigin(rawCandidate);

    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      throw new DomainError(`URL base invalida para webhook: ${origin}`);
    }

    const hostLower = parsedOrigin.hostname.toLowerCase();
    const isLocalHost = hostLower === "localhost" || hostLower === "127.0.0.1";

    if (isProd && parsedOrigin.protocol !== "https:") {
      throw new DomainError(
        "URL base invalida: en produccion solo se permite protocolo https://."
      );
    }
    if (
      !isProd &&
      parsedOrigin.protocol !== "https:" &&
      !(parsedOrigin.protocol === "http:" && isLocalHost)
    ) {
      throw new DomainError(
        "URL base invalida: solo se permite https:// (o http://localhost en desarrollo)."
      );
    }

    if (isProd) {
      if (allowedHosts.size === 0 || !allowedHosts.has(hostLower)) {
        throw new DomainError(
          "Host no autorizado para webhook: debe coincidir con NEXT_PUBLIC_APP_URL, VERCEL_PROJECT_PRODUCTION_URL o VERCEL_URL.",
          403
        );
      }
    } else if (allowedHosts.size > 0 && !isLocalHost && !allowedHosts.has(hostLower)) {
      throw new DomainError(
        "Host no autorizado para webhook: debe coincidir con los origenes configurados.",
        403
      );
    }

    const webhookUrl = new URL(
      "/api/telegram/webhook",
      parsedOrigin.origin
    ).toString();

    const token = getBotToken();
    const secretToken = process.env.TELEGRAM_WEBHOOK_SECRET?.trim() || undefined;

    if (isProd && !secretToken) {
      throw new DomainError(
        "TELEGRAM_WEBHOOK_SECRET es obligatoria en produccion para registrar el webhook.",
        500
      );
    }

    if (!token) {
      await GovernanceAuditService.log({
        entity_type: "TELEGRAM_WEBHOOK",
        entity_id: hostLower,
        entity_label: webhookUrl,
        action: "UPDATE",
        actor,
        summary: `Validacion local de webhook hacia ${webhookUrl} (sin TELEGRAM_BOT_TOKEN).`,
      });
      return {
        ok: true,
        simulated: true,
        webhook_url: webhookUrl,
        secret_configured: Boolean(secretToken),
        detail:
          "TELEGRAM_BOT_TOKEN no configurado: URL validada en modo local. Configura el token en Vercel y vuelve a vincular.",
      };
    }

    await callTelegramApi(token, "setWebhook", {
      url: webhookUrl,
      secret_token: secretToken,
      allowed_updates: ["message", "callback_query"],
    });

    await GovernanceAuditService.log({
      entity_type: "TELEGRAM_WEBHOOK",
      entity_id: hostLower,
      entity_label: webhookUrl,
      action: "UPDATE",
      actor,
      summary: `Webhook de Telegram registrado en ${webhookUrl}.`,
    });

    return {
      ok: true,
      simulated: false,
      webhook_url: webhookUrl,
      secret_configured: Boolean(secretToken),
      detail: "Webhook registrado exitosamente en Telegram Bot API.",
    };
  }
}
