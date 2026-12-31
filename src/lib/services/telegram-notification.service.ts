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
  ClinicalEventItem,
  EventCategory,
  FinancialSettings,
  IntakeConstraint,
  IntakeStatus,
  Medication,
  PayScheduleType,
  TaskStatus,
  TelegramRecipient,
} from "@/lib/types/clinical";
import {
  DEFAULT_FINANCIAL_SETTINGS,
  FinancialPlannerService,
  getNextPaydayInfo,
} from "./financial-planner.service";
import { GovernanceAuditService } from "./governance-audit.service";

export const PATIENT_PERSISTENT_KEYBOARD = {
  keyboard: [
    [{ text: "Tomas de hoy" }, { text: "Registrar peso" }],
    [{ text: "Registrar restock" }, { text: "Próximas citas" }],
    [{ text: "Estado de inventario" }, { text: "Plan de compras" }],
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

export const WEIGHT_FORCE_REPLY_INVALID_TEXT =
  "No pude leer ese peso. Escribe solo el número en kilogramos (por ejemplo: 74.5) o escribe cancelar.";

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
    .replace(/[\[\]?¿!¡.,]/g, " ")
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
  "capsula blanda": ["cápsula blanda", "cápsulas blandas"],
  "capsulas blandas": ["cápsula blanda", "cápsulas blandas"],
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

export type WeightParseResult =
  | { ok: true; value: number; hasExplicitUnit: boolean }
  | { ok: false; reason: "decimal_hint"; suggested: number; raw: number }
  | { ok: false; reason: "out_of_range" | "invalid" };

export function parseWeightInput(rawText: string): WeightParseResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, reason: "invalid" };
  }

  let hasExplicitUnit = false;
  let cleaned = stripAccents(trimmed)
    .replace(/^\/peso(?:@[a-zA-Z0-9_]+)?\s*/i, "")
    .trim();

  const prefixRegex =
    /^(?:hoy\s+)?(?:mi\s+)?(?:peso(?:\s+es|\s+de\s+hoy)?\s*[:=]?\s*|hoy\s+pese\s*|pese\s*)/i;
  if (prefixRegex.test(cleaned)) {
    const afterPrefix = cleaned.replace(prefixRegex, "").trim();
    if (/^peso/i.test(cleaned) || /peso/i.test(cleaned.slice(0, cleaned.length - afterPrefix.length))) {
      hasExplicitUnit = true;
    }
    cleaned = afterPrefix;
  } else {
    cleaned = cleaned.replace(/^hoy\s+/i, "").trim();
  }

  cleaned = cleaned.replace(/[.!?…;,]+$/g, "").trim();

  const suffixRegex =
    /\s*(?:kilogramos|kilogramo|kilos|kilo|kgs|kg)[.!?…;,]*$/i;
  if (suffixRegex.test(cleaned)) {
    hasExplicitUnit = true;
    cleaned = cleaned.replace(suffixRegex, "").trim();
  }

  cleaned = cleaned.replace(/[.!?…;,]+$/g, "").replace(/,/g, ".").trim();

  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
    return { ok: false, reason: "invalid" };
  }

  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) {
    return { ok: false, reason: "invalid" };
  }

  if (/^\d{3}$/.test(cleaned) && parsed >= 251 && parsed <= 999) {
    return {
      ok: false,
      reason: "decimal_hint",
      suggested: Number((parsed / 10).toFixed(1)),
      raw: parsed,
    };
  }

  if (parsed < 25 || parsed > 250) {
    return { ok: false, reason: "out_of_range" };
  }

  return {
    ok: true,
    value: Number(parsed.toFixed(2)),
    hasExplicitUnit,
  };
}

function getYesterdayDateStr(todayStr: string): string {
  const d = new Date(`${todayStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function isExpiredPastDay(
  dateStr: string,
  cdmxParts: { dateStr: string; hour: number }
): boolean {
  if (!DATE_STR_REGEX.test(dateStr)) return false;
  if (dateStr >= cdmxParts.dateStr) return false;
  const yesterdayStr = getYesterdayDateStr(cdmxParts.dateStr);
  return !(dateStr === yesterdayStr && cdmxParts.hour < 3);
}

function isYesterdayGraceDay(
  dateStr: string,
  cdmxParts: { dateStr: string; hour: number }
): boolean {
  if (!DATE_STR_REGEX.test(dateStr)) return false;
  return dateStr === getYesterdayDateStr(cdmxParts.dateStr) && cdmxParts.hour < 3;
}

function extractNotificationDateStr(row: {
  callback_action_payload?: string | null;
  idempotency_key?: string | null;
  trigger_date_local?: string | null;
}): string {
  const payloadMatch = row.callback_action_payload?.match(
    /^ack_cluster:[0-9a-f-]+:(\d{4}-\d{2}-\d{2})$/i
  );
  if (payloadMatch?.[1]) return payloadMatch[1];

  const keyMatch = row.idempotency_key?.match(
    /^(?:CLUSTER|LOG|MISSED_CLUSTER|MISSED_LOG)_[0-9a-f-]+_(\d{4}-\d{2}-\d{2})$/i
  );
  if (keyMatch?.[1]) return keyMatch[1];

  if (row.trigger_date_local && DATE_STR_REGEX.test(row.trigger_date_local)) {
    return row.trigger_date_local;
  }

  return getClinicalDateParts("America/Mexico_City").dateStr;
}

function formatRestockMedButtonLabel(name: string): string {
  if (name.length <= 28) return name;
  return `${name.slice(0, 17)}...${name.slice(-8)}`;
}

export type SupplyPriorityKey = "critical" | "high" | "medium" | "low";

export interface SupplyPriorityInfo {
  key: SupplyPriorityKey;
  label: string;
  inlineLabel: string;
}

export function classifySupplyPriority(days: number | null): SupplyPriorityInfo {
  if (days !== null && Number.isFinite(days) && days <= 7) {
    return {
      key: "critical",
      label: "Prioridad crítica",
      inlineLabel: "prioridad crítica",
    };
  }
  if (days !== null && Number.isFinite(days) && days <= 15) {
    return {
      key: "high",
      label: "Prioridad alta",
      inlineLabel: "prioridad alta",
    };
  }
  if (days !== null && Number.isFinite(days) && days <= 30) {
    return {
      key: "medium",
      label: "Prioridad media",
      inlineLabel: "prioridad media",
    };
  }
  return {
    key: "low",
    label: "Prioridad baja",
    inlineLabel: "prioridad baja",
  };
}

function formatSupplyDaysValue(days: number | null): string {
  if (days === null || !Number.isFinite(days) || days >= 999) return "";
  if (days < 2) {
    const oneDec = Number(days.toFixed(1));
    const text = Number.isInteger(oneDec) ? String(oneDec) : oneDec.toFixed(1);
    return `${text} ${oneDec === 1 ? "día" : "días"}`;
  }
  const rounded = Math.round(days);
  return `${rounded} ${rounded === 1 ? "día" : "días"}`;
}

const SHORT_MONTHS_ES = [
  "ene",
  "feb",
  "mar",
  "abr",
  "may",
  "jun",
  "jul",
  "ago",
  "sep",
  "oct",
  "nov",
  "dic",
];

function formatShortDayMonthEs(isoDate: string): string {
  const [, mStr, dStr] = isoDate.slice(0, 10).split("-");
  const day = Number(dStr);
  const month = SHORT_MONTHS_ES[(Number(mStr) || 1) - 1] ?? "";
  return `${day} ${month}`;
}

function formatCurrencyMxnInt(amount: number): string {
  const rounded = Math.round(amount);
  const withSep = String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `$${withSep}`;
}

function formatDateReadable(localDatetime: string): string {
  const match = localDatetime.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}:\d{2})/);
  if (!match) return localDatetime;
  const [, year, mStr, dStr, time] = match;
  const month = SHORT_MONTHS_ES[(Number(mStr) || 1) - 1] ?? mStr;
  return `${Number(dStr)} ${month} ${year}, ${time}`;
}

const KNOWN_PATIENT_BUTTON_ALIASES = new Set([
  "tomas de hoy",
  "tomas",
  "registrar peso",
  "registrar restock",
  "restock",
  "proximas citas",
  "citas",
  "estado de inventario",
  "inventario",
  "plan de compras",
  "plan",
  "compras",
]);

const KNOWN_ADMIN_BUTTON_ALIASES = new Set([
  "estado general",
  "reporte semanal",
  "cambios recientes",
]);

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

export interface TelegramMessagePayload {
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
  caption?: string;
  forward_date?: number;
  forward_origin?: unknown;
  reply_to_message?: {
    message_id?: number;
    text?: string;
  };
}

export interface TelegramUpdatePayload {
  update_id?: number;
  message?: TelegramMessagePayload;
  edited_message?: TelegramMessagePayload;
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
const RESTOCK_PLAN_SOURCE_UUID = "00000000-0000-0000-0000-000000000003";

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

export function clampTelegramHtml(html: string, maxLen = 4096): string {
  if (html.length <= maxLen) return html;
  const suffix = "\n<i>(mensaje recortado)</i>";
  const safeLimit = Math.max(1, maxLen - suffix.length - 32);
  let cut = html.slice(0, safeLimit);
  cut = cut.replace(/<[^>]*$/, "").replace(/&[a-zA-Z0-9#]*$/, "");

  const stack: string[] = [];
  const tagRe = /<(\/?)(b|i|code|u|s|pre)>/gi;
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
      return Boolean(recipient.receive_restock_alerts);
    case "QUINCENA_RESTOCK_PLAN":
      return Boolean(recipient.receive_restock_alerts);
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
  payload?: Record<string, unknown>,
  options?: { timeoutMs?: number; maxRetries?: number }
): Promise<{ ok: boolean; result?: T; description?: string }> {
  const timeoutMs = options?.timeoutMs ?? 7000;
  const maxRetries = options?.maxRetries ?? 1;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        result?: T;
        description?: string;
      };
      if (!res.ok || !data.ok) {
        const isServerError = res.status >= 500;
        const msg = redactTelegramToken(
          data.description || `Telegram API error HTTP ${res.status}`
        );
        if (isServerError && attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        throw new Error(msg);
      }
      return { ok: true, result: data.result };
    } catch (err) {
      const detail =
        err instanceof Error
          ? redactTelegramToken(err.message)
          : "Error de comunicacion con Telegram API";
      const isHttp4xx = /HTTP 4\d\d/.test(detail);
      const isNonRetryableApiError =
        !isHttp4xx &&
        !/fetch|network|timeout|abort|timed out|HTTP 5\d\d|ECONN|ENOTFOUND|EAI_AGAIN/i.test(
          detail
        );
      if (attempt < maxRetries && !isHttp4xx && !isNonRetryableApiError) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      throw new Error(detail);
    }
  }

  throw new Error("Error de comunicacion con Telegram API");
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

  static async answerCallbackQuerySafe(
    callbackQueryId: string,
    text: string
  ): Promise<void> {
    const botToken = getBotToken();
    if (!botToken || !callbackQueryId) return;
    try {
      await callTelegramApi(
        botToken,
        "answerCallbackQuery",
        {
          callback_query_id: callbackQueryId,
          text: text.slice(0, 200),
        },
        { timeoutMs: 4000, maxRetries: 0 }
      );
    } catch {
      // Mejor esfuerzo para evitar spinner colgado
    }
  }

  static formatClusterStateHtml(
    label: string,
    timeHHMM: string,
    items: Array<{ name: string; dose: string; ruleLabel: string; status: string }>,
    footerStatus?: string,
    options?: { isYesterdayGrace?: boolean }
  ): string {
    const isSingle =
      items.length === 1 &&
      /individual|dedicado/i.test(label);
    const timeLabel = options?.isYesterdayGrace
      ? `(ayer, ${escapeHtml(timeHHMM)})`
      : `de las ${escapeHtml(timeHHMM)}`;
    const heading = isSingle
      ? `Medicamento ${timeLabel}`
      : `Medicamentos ${timeLabel}`;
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
    unitsPerPackage: number | null,
    options?: { includeNavigation?: boolean }
  ): InlineKeyboardMarkup {
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];

    if (
      unitsPerPackage === null ||
      !Number.isFinite(unitsPerPackage) ||
      unitsPerPackage <= 0
    ) {
      rows.push(
        [
          {
            text: "+7 unidades",
            callback_data: truncateCallbackData(`restock_preview:${medId}:7`),
          },
          {
            text: "+10 unidades",
            callback_data: truncateCallbackData(`restock_preview:${medId}:10`),
          },
        ],
        [
          {
            text: "+14 unidades",
            callback_data: truncateCallbackData(`restock_preview:${medId}:14`),
          },
          {
            text: "+28 unidades",
            callback_data: truncateCallbackData(`restock_preview:${medId}:28`),
          },
        ],
        [
          {
            text: "+30 unidades",
            callback_data: truncateCallbackData(`restock_preview:${medId}:30`),
          },
        ]
      );
    } else {
      const pkg = Math.max(1, Math.round(unitsPerPackage));
      rows.push(
        [
          {
            text: `+1 envase (+${pkg})`,
            callback_data: truncateCallbackData(
              `restock_preview:${medId}:${pkg}`
            ),
          },
          {
            text: `+2 envases (+${pkg * 2})`,
            callback_data: truncateCallbackData(
              `restock_preview:${medId}:${pkg * 2}`
            ),
          },
        ],
        [
          {
            text: "+10 unidades",
            callback_data: truncateCallbackData(`restock_preview:${medId}:10`),
          },
          {
            text: "+5 unidades",
            callback_data: truncateCallbackData(`restock_preview:${medId}:5`),
          },
        ]
      );
    }

    if (options?.includeNavigation) {
      rows.push([
        {
          text: "Cambiar medicamento",
          callback_data: "restock_back",
        },
        {
          text: "Cancelar",
          callback_data: "restock_cancel",
        },
      ]);
    }

    return { inline_keyboard: rows };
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

  /**
   * Encola el aviso automatico pre-quincena (plan de compras) cuando faltan 2 dias o menos
   * para la proxima quincena y la hora local CDMX es >= 15:00.
   */
  static async evaluateRestockPlanSchedule(
    now: Date = new Date(),
    options?: {
      preloadedPaydayInfo?: { nextPayDate: string; daysUntilPayday: number };
      skipExistingCheck?: boolean;
    }
  ): Promise<{ queued: boolean; idempotencyKey?: string }> {
    const parts = getClinicalDateParts("America/Mexico_City", now);
    if (parts.hour < 15) {
      return { queued: false };
    }

    let paydayInfo = options?.preloadedPaydayInfo ?? null;
    if (!paydayInfo) {
      const fs = await FinancialPlannerService.getFinancialSettings();
      paydayInfo = getNextPaydayInfo(fs, parts.dateStr);
    }

    if (
      !paydayInfo ||
      paydayInfo.daysUntilPayday < 0 ||
      paydayInfo.daysUntilPayday > 2
    ) {
      return { queued: false };
    }

    const idempotencyKey = `QUINCENA_PLAN_${paydayInfo.nextPayDate}`;
    if (!options?.skipExistingCheck) {
      const existing = await query<{ id: string }>(
        `SELECT id
         FROM notification_queue
         WHERE source_type = 'QUINCENA_RESTOCK_PLAN'
           AND source_id = $1::uuid
           AND idempotency_key = $2
         LIMIT 1`,
        [RESTOCK_PLAN_SOURCE_UUID, idempotencyKey]
      );
      if (existing.rows.length > 0) {
        return { queued: false };
      }
    }

    const planHtml = await this.generatePatientRestockPlanHtml(2);
    const insRes = await query<{ id: string }>(
      `INSERT INTO notification_queue (
         source_type, source_id, stage, trigger_at, status,
         title, message, callback_action_payload, idempotency_key
       ) VALUES (
         'QUINCENA_RESTOCK_PLAN', $1::uuid, 'DAY_OF', NOW(), 'QUEUED',
         $2, $3, $4, $5
       )
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        RESTOCK_PLAN_SOURCE_UUID,
        `Plan de compras (${formatShortDayMonthEs(paydayInfo.nextPayDate)})`,
        planHtml,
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
      fs_pay_schedule_type: string | null;
      fs_payday_1: number | null;
      fs_payday_2: number | null;
      fs_biweekly_anchor_date: string | null;
      fs_planning_horizon_quincenas: number | null;
      last_restock_plan_key: string | null;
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
           fs.pay_schedule_type AS fs_pay_schedule_type,
           fs.payday_1 AS fs_payday_1,
           fs.payday_2 AS fs_payday_2,
           fs.biweekly_anchor_date::text AS fs_biweekly_anchor_date,
           fs.planning_horizon_quincenas AS fs_planning_horizon_quincenas,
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
             SELECT nq.idempotency_key
             FROM notification_queue nq
             WHERE nq.source_type = 'QUINCENA_RESTOCK_PLAN'
               AND nq.source_id = '00000000-0000-0000-0000-000000000003'::uuid
             ORDER BY nq.trigger_at DESC
             LIMIT 1
           ) AS last_restock_plan_key,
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
         LEFT JOIN financial_settings fs ON fs.id = 1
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

    const fsForPlan: Partial<FinancialSettings> = preflight
      ? {
          pay_schedule_type:
            (preflight.fs_pay_schedule_type as PayScheduleType | null) ??
            DEFAULT_FINANCIAL_SETTINGS.pay_schedule_type,
          payday_1:
            preflight.fs_payday_1 ?? DEFAULT_FINANCIAL_SETTINGS.payday_1,
          payday_2:
            preflight.fs_payday_2 ?? DEFAULT_FINANCIAL_SETTINGS.payday_2,
          biweekly_anchor_date: preflight.fs_biweekly_anchor_date ?? null,
          planning_horizon_quincenas:
            preflight.fs_planning_horizon_quincenas ??
            DEFAULT_FINANCIAL_SETTINGS.planning_horizon_quincenas,
        }
      : DEFAULT_FINANCIAL_SETTINGS;

    const paydayInfo = getNextPaydayInfo(fsForPlan, todayStr);
    const restockPlanKey = paydayInfo
      ? `QUINCENA_PLAN_${paydayInfo.nextPayDate}`
      : null;
    const shouldCheckRestockPlan =
      Boolean(paydayInfo && restockPlanKey) &&
      (paydayInfo?.daysUntilPayday ?? 99) >= 0 &&
      (paydayInfo?.daysUntilPayday ?? 99) <= 2 &&
      cdmxParts.hour >= 15 &&
      (!preflight || preflight.last_restock_plan_key !== restockPlanKey);

    if (shouldCheckRestockPlan && paydayInfo) {
      try {
        const planRes = await this.evaluateRestockPlanSchedule(now, {
          preloadedPaydayInfo: paydayInfo,
          skipExistingCheck: Boolean(preflight),
        });
        if (planRes.queued) {
          mayHaveEnqueued = true;
        }
      } catch (err) {
        preflightErrors.push({
          id: "PREFLIGHT_RESTOCK_PLAN",
          title: "Plan de compras quincenal",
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
        notif.source_type === "WEIGHT_REMINDER" ||
        notif.source_type === "RESTOCK_ALERT" ||
        notif.source_type === "QUINCENA_RESTOCK_PLAN"
          ? notif.message
          : `<b>${escapeHtml(notif.title)}</b>\n${notif.message}`;
      let replyMarkup: InlineKeyboardMarkup;
      let updatedMessageText: string | null = null;

      if (notif.source_type === "MEDICATION_INTAKE") {
        const cdmxNow = getClinicalDateParts("America/Mexico_City");
        const notifDateStr = extractNotificationDateStr(notif);
        if (isExpiredPastDay(notifDateStr, cdmxNow)) {
          await query(
            `UPDATE notification_queue
             SET status = 'ACKNOWLEDGED',
                 acknowledged_at = COALESCE(acknowledged_at, NOW()),
                 acknowledged_by_chat_id = COALESCE(acknowledged_by_chat_id, 'SYSTEM_EXPIRED'),
                 last_error = 'Expirado: recordatorio de un día anterior fuera de la ventana de gracia nocturna.',
                 locked_until = NULL
             WHERE id = $1`,
            [notif.id]
          );
          continue;
        }
        const isYesterdayGrace = isYesterdayGraceDay(notifDateStr, cdmxNow);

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
            ],
            undefined,
            { isYesterdayGrace }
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
          const triggerDate = notifDateStr;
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
            footerStatus,
            { isYesterdayGrace }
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
        const medRes = await query<{
          name: string;
          presentation: string;
          current_stock: number | null;
          days_of_supply_remaining: number | null;
          units_per_package: number | null;
        }>(
          `SELECT
             name,
             presentation,
             current_stock::float8 AS current_stock,
             days_of_supply_remaining::float8 AS days_of_supply_remaining,
             units_per_package::float8 AS units_per_package
           FROM medications
           WHERE id = $1::uuid`,
          [notif.source_id]
        );
        const medRow = medRes.rows[0];
        const unitsPerPackage = medRow?.units_per_package ?? null;
        if (medRow) {
          const stockText =
            medRow.current_stock !== null
              ? formatHumanDose(medRow.current_stock, medRow.presentation)
              : "sin stock registrado";
          const priority = classifySupplyPriority(
            medRow.days_of_supply_remaining
          );
          const daysPart = formatSupplyDaysValue(
            medRow.days_of_supply_remaining
          );
          const detailParen = daysPart
            ? ` (${daysPart}, ${priority.inlineLabel})`
            : ` (${priority.inlineLabel})`;
          htmlBody = [
            "<b>Medicamento por agotarse</b>",
            "",
            `<b>${escapeHtml(medRow.name)}</b>: quedan ${escapeHtml(stockText)}${detailParen}.`,
            "Puedes registrar la compra cuando lo tengas listo.",
          ].join("\n");
          updatedMessageText = htmlBody;
        }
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
          const remainingMs = deadlineMs - Date.now();
          if (idx > 0 && remainingMs <= 500) {
            errors.push(`${recipient.telegram_chat_id}: Presupuesto de cron agotado.`);
            continue;
          }
          try {
            const resp = await callTelegramApi<{ message_id: number }>(
              botToken,
              "sendMessage",
              {
                chat_id: recipient.telegram_chat_id,
                text: clampedBody,
                parse_mode: "HTML",
                reply_markup: replyMarkup,
              },
              {
                timeoutMs: Math.max(1000, Math.min(4000, remainingMs)),
                maxRetries: 0,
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

    const buckets: Record<
      SupplyPriorityKey,
      { label: string; rows: typeof medsRes.rows }
    > = {
      critical: { label: "Prioridad crítica", rows: [] },
      high: { label: "Prioridad alta", rows: [] },
      medium: { label: "Prioridad media", rows: [] },
      low: { label: "Prioridad baja", rows: [] },
    };
    const noStock: typeof medsRes.rows = [];

    for (const med of medsRes.rows) {
      if (med.current_stock === null) {
        noStock.push(med);
      } else {
        const p = classifySupplyPriority(med.days_of_supply_remaining);
        buckets[p.key].rows.push(med);
      }
    }

    const priorityOrder: SupplyPriorityKey[] = [
      "critical",
      "high",
      "medium",
      "low",
    ];
    for (const key of priorityOrder) {
      const group = buckets[key];
      if (group.rows.length === 0) continue;
      lines.push("", `<b>${group.label}</b>`);
      for (const med of group.rows) {
        const stockText = formatHumanDose(
          med.current_stock as number,
          med.presentation
        );
        const daysPart = formatSupplyDaysValue(med.days_of_supply_remaining);
        const daysSuffix = daysPart ? ` (${daysPart})` : "";
        lines.push(
          `- ${escapeHtml(med.name)}: ${escapeHtml(stockText)}${daysSuffix}`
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

  static async generatePatientRestockPlanHtml(
    bucketsToShow = 2
  ): Promise<string> {
    type PlanPayload = {
      settings: FinancialSettings | null;
      medications: Medication[];
      events: ClinicalEventItem[];
    };

    const planRes = await query<{ payload: PlanPayload | string }>(
      `WITH
       settings_cte AS (
         SELECT
           id, currency, pay_schedule_type, payday_1, payday_2,
           biweekly_anchor_date::text AS biweekly_anchor_date,
           quincenal_budget_cap::float8 AS quincenal_budget_cap,
           monthly_budget_cap::float8 AS monthly_budget_cap,
           safety_buffer_days, planning_horizon_quincenas,
           include_events_in_plan, updated_at
         FROM financial_settings
         WHERE id = 1
         LIMIT 1
       ),
       meds_cte AS (
         SELECT
           id, name, active_ingredient, presentation,
           units_per_package::float8 AS units_per_package,
           package_price::float8 AS package_price,
           dose_amount::float8 AS dose_amount,
           alternate_dose_amount::float8 AS alternate_dose_amount,
           current_stock::float8 AS current_stock,
           frequency_type, frequency_value, tolerance_window_mins,
           intake_rule, active_days,
           schedule_start_date::text AS schedule_start_date,
           daily_consumption_rate::float8 AS daily_consumption_rate,
           days_of_supply_remaining::float8 AS days_of_supply_remaining,
           preferred_pharmacy, purchase_priority, safety_buffer_days,
           clinical_notes, is_active, archived_at, discontinuation_reason,
           created_at, updated_at
         FROM medications
         WHERE is_active = TRUE
         ORDER BY days_of_supply_remaining ASC NULLS LAST, name ASC
       ),
       events_cte AS (
         SELECT
           id, title, category, specialist_or_center, location_address,
           event_datetime, is_recurring, recurrence_interval_days,
           medication_id, parent_event_id, preparation_instructions,
           estimated_cost::float8 AS estimated_cost,
           actual_cost::float8 AS actual_cost,
           periodicity_label, date_is_estimated, notes,
           is_completed, completed_at, created_at, updated_at
         FROM clinical_events
         WHERE is_completed = FALSE
         ORDER BY event_datetime ASC
       )
       SELECT json_build_object(
         'settings', (SELECT row_to_json(settings_cte) FROM settings_cte),
         'medications', COALESCE((SELECT json_agg(row_to_json(meds_cte)) FROM meds_cte), '[]'::json),
         'events', COALESCE((SELECT json_agg(row_to_json(events_cte)) FROM events_cte), '[]'::json)
       ) AS payload`
    );

    const rawPayload = planRes.rows[0]?.payload;
    const payload: PlanPayload =
      typeof rawPayload === "string"
        ? (JSON.parse(rawPayload) as PlanPayload)
        : rawPayload ?? { settings: null, medications: [], events: [] };

    const meds = payload.medications ?? [];
    const events = payload.events ?? [];
    const snapshot = FinancialPlannerService.buildFinancialSnapshot(
      meds,
      events,
      payload.settings,
      []
    );

    const medById = new Map<string, Medication>();
    for (const m of meds) {
      medById.set(m.id, m);
    }

    const visibleBuckets = snapshot.buckets.slice(
      0,
      Math.max(1, bucketsToShow)
    );
    const lines: string[] = ["<b>Plan de compras</b>"];

    let bucketsWithItems = 0;
    let hasCriticalOrHigh = false;

    visibleBuckets.forEach((bucket, idx) => {
      const heading =
        idx === 0
          ? `Próxima quincena (${formatShortDayMonthEs(bucket.pay_date)})`
          : idx === 1
          ? `Siguiente quincena (${formatShortDayMonthEs(bucket.pay_date)})`
          : `Quincena ${idx + 1} (${formatShortDayMonthEs(bucket.pay_date)})`;

      lines.push("", `<b>${escapeHtml(heading)}</b>`);

      if (bucket.purchases.length === 0 && bucket.events.length === 0) {
        lines.push("Sin compras previstas para esta quincena.");
        return;
      }

      bucketsWithItems += 1;

      const groupedPurchases = new Map<
        string,
        {
          medication_id: string;
          medication_name: string;
          packages: number;
          total_cost: number;
          urgent_before_payday: boolean;
        }
      >();
      for (const purchase of bucket.purchases) {
        const existing = groupedPurchases.get(purchase.medication_id);
        if (existing) {
          existing.packages += purchase.packages;
          existing.total_cost += purchase.total_cost;
          existing.urgent_before_payday =
            existing.urgent_before_payday || purchase.urgent_before_payday;
        } else {
          groupedPurchases.set(purchase.medication_id, {
            medication_id: purchase.medication_id,
            medication_name: purchase.medication_name,
            packages: purchase.packages,
            total_cost: purchase.total_cost,
            urgent_before_payday: purchase.urgent_before_payday,
          });
        }
      }

      for (const purchase of groupedPurchases.values()) {
        const med = medById.get(purchase.medication_id);
        const daysRemaining = med?.days_of_supply_remaining ?? null;
        const priority = classifySupplyPriority(daysRemaining);
        if (priority.key === "critical" || priority.key === "high") {
          hasCriticalOrHigh = true;
        }
        const pkgLabel =
          purchase.packages === 1
            ? "1 envase"
            : `${purchase.packages} envases`;
        const costText =
          Number.isFinite(purchase.total_cost) && purchase.total_cost > 0
            ? ` (${formatCurrencyMxnInt(purchase.total_cost)})`
            : "";
        const daysPart = formatSupplyDaysValue(daysRemaining);
        const daysParen = daysPart ? ` (${daysPart})` : "";
        const urgentSuffix = purchase.urgent_before_payday
          ? " (compra antes de quincena)"
          : "";
        lines.push(
          `- ${escapeHtml(purchase.medication_name)}: ${pkgLabel}${costText} - ${priority.inlineLabel}${daysParen}${urgentSuffix}`
        );
      }

      for (const evt of bucket.events) {
        const costText =
          Number.isFinite(evt.estimated_cost) && evt.estimated_cost > 0
            ? `: ${formatCurrencyMxnInt(evt.estimated_cost)}`
            : "";
        lines.push(`- ${escapeHtml(evt.title)}${costText}`);
      }

      lines.push(`Total estimado: ${formatCurrencyMxnInt(bucket.total_cost)}`);
    });

    if (bucketsWithItems >= 2 || hasCriticalOrHigh) {
      lines.push(
        "",
        "Sugerencia: prioriza primero los de prioridad crítica y alta, y deja los de prioridad media o baja para la siguiente quincena para repartir el gasto."
      );
    }

    if (snapshot.incomplete_pricing_medications.length > 0) {
      lines.push("", "<b>Pendientes de stock o precio</b>");
      for (const inc of snapshot.incomplete_pricing_medications) {
        lines.push(`- ${escapeHtml(inc.name)}`);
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
    }>,
    options?: {
      excludeRef?: { chat_id: string | number; message_id: number };
      origin?: "WEB" | "TELEGRAM";
    }
  ): Promise<void> {
    if (notifications.length === 0) {
      return;
    }

    const botToken = getBotToken();
    const originFooter =
      options?.origin === "TELEGRAM"
        ? "Actualizado desde Telegram."
        : "Actualizado desde el panel web.";

    for (const notif of notifications) {
      const stockLabel = formatHumanDose(
        medication.current_stock,
        medication.presentation
      );
      const updatedHtml = [
        `<b>${escapeHtml(medication.name)}</b>`,
        "",
        `Stock actualizado: ${escapeHtml(stockLabel)}.`,
        originFooter,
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
        if (
          options?.excludeRef &&
          String(ref.chat_id) === String(options.excludeRef.chat_id) &&
          ref.message_id === options.excludeRef.message_id
        ) {
          continue;
        }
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

  private static async buildRestockMenuPayload(): Promise<{
    hasMeds: boolean;
    statusHtml: string;
    inlineKeyboard?: InlineKeyboardMarkup;
  }> {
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
      return {
        hasMeds: false,
        statusHtml: "No hay medicamentos activos registrados.",
      };
    }

    const statusHtml = [
      "<b>Registrar restock</b>",
      "",
      "Elige el medicamento al que deseas agregar unidades:",
    ].join("\n");

    const rows: Array<Array<{ text: string; callback_data: string }>> =
      medsRes.rows.map((m) => {
        const label = formatRestockMedButtonLabel(m.name);
        return [
          {
            text:
              m.current_stock === null
                ? `${label} (sin stock)`
                : `${label} (${m.current_stock} u.)`,
            callback_data: truncateCallbackData(`restock_sel:${m.id}`),
          },
        ];
      });

    rows.push([{ text: "Cancelar", callback_data: "restock_cancel" }]);

    return {
      hasMeds: true,
      statusHtml,
      inlineKeyboard: { inline_keyboard: rows },
    };
  }

  private static async acknowledgeAndClearWeightReminders(
    botToken: string | null,
    fromId: string
  ): Promise<void> {
    const ackRes = await query<{
      id: string;
      message: string;
      telegram_message_ids: unknown;
    }>(
      `UPDATE notification_queue
       SET status = 'ACKNOWLEDGED',
           acknowledged_at = NOW(),
           acknowledged_by_chat_id = $1
       WHERE source_type = 'WEIGHT_REMINDER'
         AND status = 'SENT'
       RETURNING id, message, telegram_message_ids`,
      [fromId]
    );

    if (!botToken || ackRes.rows.length === 0) return;

    for (const row of ackRes.rows) {
      const refs = parseDeliveredMessageRefs(row.telegram_message_ids);
      for (const ref of refs) {
        if (ref.simulated) continue;
        await editTelegramMessageSafe(
          botToken,
          ref.chat_id,
          ref.message_id,
          row.message,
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

        const cdmxParts = getClinicalDateParts("America/Mexico_City");
        if (isExpiredPastDay(dateStr, cdmxParts)) {
          const existingText = cq.message?.text
            ? escapeHtml(cq.message.text)
            : "Medicamentos";
          await editCurrentMessageSafe(existingText, { inline_keyboard: [] });
          await answerSafe("Ese recordatorio es de un día anterior y ya cerró.");
          return {
            ok: true,
            action: "expired_reminder",
            message: `Bloque ${clusterId} (${dateStr}) de dia anterior expirado.`,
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

        const idempotencyKey = `CLUSTER_${clusterId}_${dateStr}`;

        if (result.updatedCount === 0) {
          const storedNotif = await query<{ message: string }>(
            `SELECT message
             FROM notification_queue
             WHERE source_type = 'MEDICATION_INTAKE'
               AND source_id = $1::uuid
               AND idempotency_key = $2
             LIMIT 1`,
            [clusterId, idempotencyKey]
          );
          const cleanHtml =
            storedNotif.rows[0]?.message ||
            (cq.message?.text ? escapeHtml(cq.message.text) : "Medicamentos");
          await editCurrentMessageSafe(cleanHtml, { inline_keyboard: [] });
          await answerSafe("Este bloque ya estaba confirmado.");
          return {
            ok: true,
            action: "ack_cluster",
            message: `Bloque ${clusterId} (${dateStr}) ya estaba confirmado.`,
            statusHtml: cleanHtml,
          };
        }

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
            idempotencyKey,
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
          [clusterId, statusHtml, idempotencyKey]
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

        const existingRes = await query<{
          cluster_id: string | null;
          date_str: string;
          status: IntakeStatus;
        }>(
          `SELECT cluster_id,
                  (scheduled_for AT TIME ZONE 'America/Mexico_City')::date::text AS date_str,
                  status
           FROM intake_logs
           WHERE id = $1::uuid
           LIMIT 1`,
          [intakeLogId]
        );
        const existingLog = existingRes.rows[0];
        if (!existingLog) {
          await answerSafe("No se encontró ese registro de toma.");
          return {
            ok: true,
            action: "ignored",
            message: "Registro de toma no encontrado.",
          };
        }

        const cdmxParts = getClinicalDateParts("America/Mexico_City");
        if (isExpiredPastDay(existingLog.date_str, cdmxParts)) {
          const existingText = cq.message?.text
            ? escapeHtml(cq.message.text)
            : "Medicamento";
          await editCurrentMessageSafe(existingText, { inline_keyboard: [] });
          await answerSafe("Ese recordatorio es de un día anterior y ya cerró.");
          return {
            ok: true,
            action: "expired_reminder",
            message: `Toma ${intakeLogId} (${existingLog.date_str}) de dia anterior expirada.`,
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
        const logMeta = updateRes.rows[0] ?? existingLog;

        if (!logMeta.cluster_id) {
          const logKey = `LOG_${intakeLogId}_${logMeta.date_str}`;
          let statusHtml: string;
          if (!wasNewlyTaken) {
            const storedNotif = await query<{ message: string }>(
              `SELECT message FROM notification_queue WHERE idempotency_key = $1 LIMIT 1`,
              [logKey]
            );
            statusHtml =
              storedNotif.rows[0]?.message ||
              (cq.message?.text
                ? escapeHtml(cq.message.text)
                : "<b>Toma confirmada</b>");
            await editCurrentMessageSafe(statusHtml, { inline_keyboard: [] });
            await answerSafe("Esa toma ya estaba registrada.");
            return {
              ok: true,
              action: "ack_log_completed",
              message: `Toma ${intakeLogId} ya estaba confirmada.`,
              statusHtml,
            };
          }

          const hhmm = formatLocalHHMM();
          statusHtml = cq.message?.text
            ? `${escapeHtml(cq.message.text)}\n\nConfirmado a las ${hhmm}.`
            : `<b>Toma confirmada</b>\n\nConfirmado a las ${hhmm}.`;
          await query(
            `UPDATE notification_queue
             SET status = 'ACKNOWLEDGED',
                 acknowledged_at = NOW(),
                 acknowledged_by_chat_id = $3,
                 message = CASE WHEN idempotency_key = $1 THEN $4 ELSE message END
             WHERE idempotency_key IN ($1, $2)
               AND status != 'ACKNOWLEDGED'`,
            [
              logKey,
              `MISSED_LOG_${intakeLogId}_${logMeta.date_str}`,
              fromId,
              statusHtml,
            ]
          );
          await editCurrentMessageSafe(statusHtml, { inline_keyboard: [] });
          await answerSafe("Toma confirmada.");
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
        const notifId = parts[1];
        let reminderHtml = cq.message?.text
          ? escapeHtml(cq.message.text)
          : "<b>Control de peso</b>";
        if (notifId && UUID_REGEX.test(notifId)) {
          const notifRes = await query<{ message: string }>(
            `SELECT message FROM notification_queue WHERE id = $1::uuid LIMIT 1`,
            [notifId]
          );
          if (notifRes.rows[0]?.message) {
            reminderHtml = notifRes.rows[0].message;
          }
        }
        await editCurrentMessageSafe(reminderHtml, { inline_keyboard: [] });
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

      if (prefix === "weight_confirm" && parts[1]) {
        const parsed = parseWeightInput(parts[1]);
        if (!parsed.ok) {
          await editCurrentMessageSafe(WEIGHT_INVALID_TEXT, {
            inline_keyboard: [],
          });
          await answerSafe("Valor de peso inválido.");
          return {
            ok: true,
            action: "weight_invalid",
            message: "Valor de peso invalido en confirmacion.",
            statusHtml: WEIGHT_INVALID_TEXT,
          };
        }

        const { PatientDossierService } = await import(
          "./patient-dossier.service"
        );
        await PatientDossierService.upsertDailyWeight({
          weight_kg: parsed.value,
          recorded_by: actorDisplay,
        });

        await this.acknowledgeAndClearWeightReminders(botToken, fromId);

        const formattedWeight = String(Number(parsed.value.toFixed(2)));
        const confirmHtml = `Listo. Se registró tu peso de hoy: ${formattedWeight} kg.`;
        await editCurrentMessageSafe(confirmHtml, { inline_keyboard: [] });
        await answerSafe(`Peso registrado: ${formattedWeight} kg.`);
        return {
          ok: true,
          action: "weight_logged",
          message: `Peso registrado: ${formattedWeight} kg.`,
          statusHtml: confirmHtml,
        };
      }

      if (prefix === "weight_cancel") {
        const cancelHtml = "Registro cancelado.";
        await editCurrentMessageSafe(cancelHtml, { inline_keyboard: [] });
        await answerSafe("Registro cancelado.");
        return {
          ok: true,
          action: "weight_cancelled",
          message: "Registro de peso cancelado.",
          statusHtml: cancelHtml,
        };
      }

      if (prefix === "restock_back") {
        const menu = await this.buildRestockMenuPayload();
        await editCurrentMessageSafe(
          menu.statusHtml,
          menu.inlineKeyboard ?? { inline_keyboard: [] }
        );
        await answerSafe("Elige un medicamento.");
        return {
          ok: true,
          action: "restock_back",
          message: "Regreso al menu de restock.",
          statusHtml: menu.statusHtml,
        };
      }

      if (prefix === "restock_cancel") {
        const cancelHtml = "Registro de restock cancelado.";
        await editCurrentMessageSafe(cancelHtml, { inline_keyboard: [] });
        await answerSafe("Registro de restock cancelado.");
        return {
          ok: true,
          action: "restock_cancel",
          message: cancelHtml,
          statusHtml: cancelHtml,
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

        const stockText =
          med.current_stock === null
            ? "sin stock registrado"
            : formatHumanDose(med.current_stock, med.presentation);
        const daysText =
          med.days_of_supply_remaining === null
            ? "pendiente"
            : `${med.days_of_supply_remaining} días`;
        const promptLine =
          med.units_per_package === null
            ? "Este medicamento aún no tiene tamaño de envase registrado. Elige cuántas unidades agregar:"
            : "Elige cuántas unidades quieres agregar:";

        const statusHtml = [
          `<b>Restock: ${escapeHtml(med.name)}</b>`,
          "",
          `Stock actual: ${escapeHtml(stockText)}`,
          `Cobertura estimada: ${escapeHtml(daysText)}`,
          "",
          promptLine,
        ].join("\n");

        const replyMarkup = this.buildRestockInlineKeyboard(
          med.id,
          med.units_per_package,
          { includeNavigation: true }
        );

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

      if (prefix === "restock_preview" && parts[1] && parts[2]) {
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
            message: "Parametros de preview de restock invalidos.",
          };
        }

        const medRes = await query<{
          id: string;
          name: string;
          presentation: string;
          current_stock: number | null;
        }>(
          `SELECT id, name, presentation, current_stock::float8 AS current_stock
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

        const nuevoStock = Number(((med.current_stock ?? 0) + qty).toFixed(2));
        const addedLabel = formatHumanDose(qty, med.presentation);
        const statusHtml = `Vas a agregar ${escapeHtml(addedLabel)} a ${escapeHtml(med.name)}.\nStock resultante: ${nuevoStock}.\n\n¿Confirmar?`;
        const previewMarkup: InlineKeyboardMarkup = {
          inline_keyboard: [
            [
              {
                text: "Confirmar",
                callback_data: truncateCallbackData(`restock_add:${medId}:${qty}`),
              },
              {
                text: "Cambiar",
                callback_data: truncateCallbackData(`restock_sel:${medId}`),
              },
              {
                text: "Cancelar",
                callback_data: "restock_cancel",
              },
            ],
          ],
        };

        await editCurrentMessageSafe(statusHtml, previewMarkup);
        await answerSafe("Confirma el restock.");
        return {
          ok: true,
          action: "restock_preview",
          message: `Vista previa de restock para ${med.name} (+${qty}).`,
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

        const excludeTelegramRef =
          cq.message?.chat?.id !== undefined &&
          cq.message?.message_id !== undefined
            ? {
                chat_id: cq.message.chat.id,
                message_id: cq.message.message_id,
              }
            : undefined;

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
            excludeTelegramRef,
          }
        );
        safeRevalidateHome();

        const addedLabel = formatHumanDose(qty, updatedMed.presentation);
        const totalLabel = formatHumanDose(
          updatedMed.current_stock ?? 0,
          updatedMed.presentation
        );
        const statusHtml = `Listo. Se agregaron ${escapeHtml(addedLabel)} a ${escapeHtml(updatedMed.name)}. Stock actual: ${escapeHtml(totalLabel)}.`;

        await editCurrentMessageSafe(statusHtml, { inline_keyboard: [] });
        await answerSafe(`Se agregaron ${addedLabel} a ${updatedMed.name}.`);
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

        const notifLookup = await query<{
          id: string;
          source_type: string;
          source_id: string;
          status: AlertStatus;
          title: string;
          message: string;
          callback_action_payload: string | null;
          idempotency_key: string;
          trigger_date_local: string;
        }>(
          `SELECT id, source_type, source_id, status, title, message,
                  callback_action_payload, idempotency_key,
                  (trigger_at AT TIME ZONE 'America/Mexico_City')::date::text AS trigger_date_local
           FROM notification_queue
           WHERE id = $1::uuid
           LIMIT 1`,
          [notifId]
        );
        const notifRow = notifLookup.rows[0];
        if (!notifRow) {
          await answerSafe("Recordatorio no encontrado.");
          return {
            ok: true,
            action: "ignored",
            message: "Notificacion no encontrada.",
          };
        }

        if (!isAdminSender && notifRow.source_type !== "MEDICATION_INTAKE") {
          await answerSafe(
            "Esta acción no está disponible o el recordatorio ya fue atendido."
          );
          return {
            ok: true,
            action: "unauthorized_action",
            message: "snooze denegado para tipo de alerta no permitido.",
          };
        }

        const baseBodyHtml =
          notifRow.source_type === "WEEKLY_REPORT" ||
          notifRow.source_type === "MISSED_INTAKE_ALERT" ||
          notifRow.source_type === "PATIENT_CHANGE_ALERT" ||
          notifRow.source_type === "WEIGHT_REMINDER" ||
          notifRow.source_type === "RESTOCK_ALERT" ||
          notifRow.source_type === "QUINCENA_RESTOCK_PLAN" ||
          notifRow.source_type === "MEDICATION_INTAKE"
            ? notifRow.message
            : notifRow.title
            ? `<b>${escapeHtml(notifRow.title)}</b>\n${notifRow.message}`
            : notifRow.message;
        const safeBaseHtml =
          baseBodyHtml.trim() ||
          escapeHtml(cq.message?.text ?? "Recordatorio");

        if (notifRow.status === "ACKNOWLEDGED") {
          await editCurrentMessageSafe(safeBaseHtml, { inline_keyboard: [] });
          await answerSafe("Este recordatorio ya fue atendido.");
          return {
            ok: true,
            action: "snooze_already_done",
            message: "Recordatorio ya atendido.",
            statusHtml: safeBaseHtml,
          };
        }

        const cdmxParts = getClinicalDateParts("America/Mexico_City");
        const notifDateStr = extractNotificationDateStr(notifRow);
        if (isExpiredPastDay(notifDateStr, cdmxParts)) {
          await editCurrentMessageSafe(safeBaseHtml, { inline_keyboard: [] });
          await answerSafe("Ese recordatorio es de un día anterior y ya cerró.");
          return {
            ok: true,
            action: "snooze_expired",
            message: "Recordatorio de dia anterior expirado.",
            statusHtml: safeBaseHtml,
          };
        }

        const snoozeRes = await query<{ id: string }>(
          `UPDATE notification_queue
           SET trigger_at = GREATEST(trigger_at, NOW()) + ($2 || ' minutes')::INTERVAL,
               status = 'QUEUED'
           WHERE id = $1::uuid
             AND status IN ('QUEUED', 'SENT')
             AND ($3::boolean OR source_type = 'MEDICATION_INTAKE')
           RETURNING id`,
          [notifId, String(mins), isAdminSender]
        );

        if (snoozeRes.rows.length === 0) {
          await editCurrentMessageSafe(safeBaseHtml, { inline_keyboard: [] });
          await answerSafe("Este recordatorio ya fue atendido.");
          return {
            ok: true,
            action: "unauthorized_action",
            message: "snooze denegado o notificacion ya confirmada.",
          };
        }

        const snoozedText = `${safeBaseHtml}\n\nPospuesto ${mins} minutos.`;
        const confirmCallback = truncateCallbackData(
          notifRow.callback_action_payload || `ack_notif:${notifId}`
        );
        const confirmMarkup: InlineKeyboardMarkup = {
          inline_keyboard: [
            [
              {
                text:
                  notifRow.source_type === "MEDICATION_INTAKE"
                    ? "Confirmar"
                    : "Entendido",
                callback_data: confirmCallback,
              },
            ],
          ],
        };
        await editCurrentMessageSafe(snoozedText, confirmMarkup);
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
               AND ($4::boolean OR source_type IN ('MEDICATION_INTAKE', 'CLINICAL_EVENT', 'WEIGHT_REMINDER', 'QUINCENA_RESTOCK_PLAN'))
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
               AND ($3::boolean OR source_type IN ('MEDICATION_INTAKE', 'CLINICAL_EVENT', 'WEIGHT_REMINDER', 'QUINCENA_RESTOCK_PLAN'))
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
                   AND source_type NOT IN ('MEDICATION_INTAKE', 'CLINICAL_EVENT', 'WEIGHT_REMINDER', 'QUINCENA_RESTOCK_PLAN')
                 LIMIT 1`,
                [sourceOrId, data]
              )
            : await query<{ id: string }>(
                `SELECT id
                 FROM notification_queue
                 WHERE callback_action_payload = $1
                   AND source_type NOT IN ('MEDICATION_INTAKE', 'CLINICAL_EVENT', 'WEIGHT_REMINDER', 'QUINCENA_RESTOCK_PLAN')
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

        if (cq.message?.text) {
          await editCurrentMessageSafe(escapeHtml(cq.message.text), {
            inline_keyboard: [],
          });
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

    const isEditedMessage = !update.message && Boolean(update.edited_message);
    const incomingMsg = update.message ?? update.edited_message;
    const msgText = (incomingMsg?.text ?? incomingMsg?.caption ?? "").trim();
    const chatId = incomingMsg?.chat?.id;
    const msgChatType = incomingMsg?.chat?.type;
    const fromId = incomingMsg?.from?.id ?? chatId;
    const replyToText = incomingMsg?.reply_to_message?.text;

    if (incomingMsg && chatId !== undefined) {
      if (msgChatType && msgChatType !== "private") {
        return {
          ok: true,
          action: "unauthorized_chat",
          message: "Chats grupales o canales no permitidos.",
          statusHtml:
            "Este bot funciona únicamente en chats privados.",
        };
      }

      const normalizedCmd =
        msgText.split(/\s+/)[0]?.split("@")[0]?.toLowerCase() ?? "";
      const normalizedBtn = normalizeTelegramButtonText(msgText);

      if (
        isEditedMessage &&
        normalizedCmd !== "/peso" &&
        !isWeightPromptReply(replyToText)
      ) {
        return {
          ok: true,
          action: "noop",
          message: "Edicion de mensaje ignorada.",
        };
      }

      const senderRec =
        fromId !== undefined
          ? await this.resolveRecipientByChat(String(fromId))
          : null;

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

      if (
        incomingMsg.forward_date !== undefined ||
        incomingMsg.forward_origin !== undefined
      ) {
        const fwdHtml =
          "Usa los botones de abajo para consultar o registrar información.";
        await sendTelegramMessageSafe(
          botToken,
          chatId,
          fwdHtml,
          defaultKeyboard
        );
        return {
          ok: true,
          action: "forwarded_ignored",
          message: "Mensaje reenviado ignorado.",
          statusHtml: fwdHtml,
        };
      }

      if (msgText === "") {
        const mediaHtml =
          "Solo puedo leer mensajes escritos. Usa los botones de abajo o escribe tu respuesta.";
        await sendTelegramMessageSafe(
          botToken,
          chatId,
          mediaHtml,
          isWeightPromptReply(replyToText)
            ? WEIGHT_FORCE_REPLY_MARKUP
            : defaultKeyboard
        );
        return {
          ok: true,
          action: "unsupported_media",
          message: "Mensaje sin texto ignorado.",
          statusHtml: mediaHtml,
        };
      }

      const patientMenuHtml = [
        "<b>Seguimiento médico</b>",
        "",
        "Usa los botones de abajo para consultar tus tomas de hoy, registrar tu peso, revisar tus citas o actualizar tu inventario.",
      ].join("\n");

      const handleWeightSubmission = async (
        rawWeightText: string,
        fromForceReply = false
      ) => {
        const parsedResult = parseWeightInput(rawWeightText);
        if (!parsedResult.ok) {
          const replyText =
            parsedResult.reason === "decimal_hint"
              ? `¿Quisiste decir ${parsedResult.suggested.toFixed(1)} kg? Escríbelo con punto decimal (por ejemplo: ${parsedResult.suggested.toFixed(1)}).`
              : fromForceReply
              ? WEIGHT_FORCE_REPLY_INVALID_TEXT
              : WEIGHT_INVALID_TEXT;
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            replyText,
            fromForceReply ? WEIGHT_FORCE_REPLY_MARKUP : defaultKeyboard
          );
          return {
            ok: true,
            action: "weight_invalid",
            message:
              parsedResult.reason === "decimal_hint"
                ? `Sugerencia de decimal enviada (${parsedResult.suggested.toFixed(1)} kg).`
                : "Valor de peso invalido.",
            statusHtml: replyText,
          };
        }

        const { PatientDossierService } = await import(
          "./patient-dossier.service"
        );
        await PatientDossierService.upsertDailyWeight({
          weight_kg: parsedResult.value,
          recorded_by: actorDisplay,
        });

        await this.acknowledgeAndClearWeightReminders(
          botToken,
          String(fromId)
        );

        const formattedWeight = String(Number(parsedResult.value.toFixed(2)));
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

      const isKnownMenuButton =
        KNOWN_PATIENT_BUTTON_ALIASES.has(normalizedBtn) ||
        KNOWN_ADMIN_BUTTON_ALIASES.has(normalizedBtn) ||
        normalizedCmd.startsWith("/");

      // Flujo stateless: respuesta al ForceReply de peso (los botones del menu siempre tienen prioridad)
      if (isWeightPromptReply(replyToText) && !isKnownMenuButton) {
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
        return handleWeightSubmission(msgText, true);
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
        return handleWeightSubmission(argText, false);
      }

      if (
        normalizedCmd === "/start" ||
        normalizedCmd === "/menu" ||
        normalizedCmd === "/ayuda"
      ) {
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

      if (
        normalizedBtn === "tomas de hoy" ||
        normalizedBtn === "tomas" ||
        normalizedCmd === "/tomas"
      ) {
        const cdmxParts = getClinicalDateParts("America/Mexico_City");
        const todayStr = cdmxParts.dateStr;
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

        const confirmedClusters = Array.from(clusterMap.values()).filter(
          (c) =>
            c.pendingItems.length === 0 &&
            c.items.length > 0 &&
            c.takenCount === c.items.length
        );
        const confirmedTimes = confirmedClusters.map((c) =>
          c.anchorTime.slice(0, 5)
        );
        const pendingClusters = Array.from(clusterMap.values()).filter(
          (c) => c.pendingItems.length > 0
        );

        if (pendingClusters.length === 0 && unclusteredRes.rows.length === 0) {
          const statusHtml =
            confirmedTimes.length > 0
              ? `Todas tus tomas de hoy ya están confirmadas (${confirmedTimes.join(", ")}).`
              : "Todas tus tomas de hoy ya están confirmadas.";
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

        if (confirmedTimes.length > 0) {
          const summaryHtml = `<b>Tomas de hoy</b>\n\nYa confirmadas: ${confirmedTimes.join(", ")}`;
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            summaryHtml,
            defaultKeyboard,
            simOffset
          );
          simOffset += 1;
          blocksHtml.push(summaryHtml);
        }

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
          const [hhStr, mmStr] = cluster.anchorTime.split(":");
          const anchorMinutes = Number(hhStr) * 60 + Number(mmStr || 0);
          const isFutureBlock = anchorMinutes > cdmxParts.totalMinutes;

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
                 CASE
                   WHEN (($2::text)::timestamp AT TIME ZONE 'America/Mexico_City') <= NOW() THEN 'SENT'::alert_status
                   ELSE 'QUEUED'::alert_status
                 END,
                 $3, $4, $5, $6
               )
               ON CONFLICT (idempotency_key) DO UPDATE
               SET message = EXCLUDED.message,
                   status = CASE
                     WHEN notification_queue.status = 'ACKNOWLEDGED'
                       THEN CASE
                         WHEN EXCLUDED.trigger_at <= NOW() THEN 'SENT'::alert_status
                         ELSE 'QUEUED'::alert_status
                       END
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
              isFutureBlock ? null : notifRow.id,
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

      if (
        normalizedBtn === "registrar restock" ||
        normalizedBtn === "restock" ||
        normalizedCmd === "/restock"
      ) {
        const menu = await this.buildRestockMenuPayload();
        await sendTelegramMessageSafe(
          botToken,
          chatId,
          menu.statusHtml,
          menu.hasMeds ? menu.inlineKeyboard : defaultKeyboard
        );

        return {
          ok: true,
          action: "restock_menu",
          message: menu.hasMeds
            ? `Menú de restock enviado (${menu.inlineKeyboard!.inline_keyboard.length - 1} medicamentos).`
            : menu.statusHtml,
          statusHtml: menu.statusHtml,
        };
      }

      if (
        normalizedBtn === "proximas citas" ||
        normalizedBtn === "citas" ||
        normalizedCmd === "/citas"
      ) {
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
          const dt = formatDateReadable(evt.event_datetime_local);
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
        normalizedBtn === "inventario" ||
        normalizedBtn === "estado general" ||
        normalizedCmd === "/estado"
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

      if (
        normalizedBtn === "plan de compras" ||
        normalizedBtn === "plan" ||
        normalizedBtn === "compras" ||
        normalizedCmd === "/plan"
      ) {
        const statusHtml = await this.generatePatientRestockPlanHtml(2);
        await sendTelegramMessageSafe(
          botToken,
          chatId,
          statusHtml,
          defaultKeyboard
        );
        return {
          ok: true,
          action: "plan_compras",
          message: "Plan de compras quincenal enviado.",
          statusHtml,
        };
      }

      if (!isKnownMenuButton) {
        const looseWeight = parseWeightInput(msgText);
        if (looseWeight.ok) {
          if (looseWeight.hasExplicitUnit) {
            return handleWeightSubmission(msgText, false);
          }
          const val = String(Number(looseWeight.value.toFixed(2)));
          const confirmPrompt = `¿Quieres registrar ${val} kg como tu peso de hoy?`;
          const confirmMarkup: InlineKeyboardMarkup = {
            inline_keyboard: [
              [
                {
                  text: `Confirmar (${val} kg)`,
                  callback_data: truncateCallbackData(`weight_confirm:${val}`),
                },
                {
                  text: "Cancelar",
                  callback_data: "weight_cancel",
                },
              ],
            ],
          };
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            confirmPrompt,
            confirmMarkup
          );
          return {
            ok: true,
            action: "weight_confirm_prompt",
            message: `Confirmacion de peso solicitada (${val} kg).`,
            statusHtml: confirmPrompt,
          };
        }
        if (looseWeight.reason === "decimal_hint") {
          const hintHtml = `¿Quisiste decir ${looseWeight.suggested.toFixed(1)} kg? Escríbelo con punto decimal (por ejemplo: ${looseWeight.suggested.toFixed(1)}).`;
          await sendTelegramMessageSafe(
            botToken,
            chatId,
            hintHtml,
            defaultKeyboard
          );
          return {
            ok: true,
            action: "weight_invalid",
            message: `Sugerencia de decimal enviada (${looseWeight.suggested.toFixed(1)} kg).`,
            statusHtml: hintHtml,
          };
        }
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
        input.receive_restock_alerts ?? true,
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
           receive_restock_alerts = COALESCE($6, receive_restock_alerts),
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
