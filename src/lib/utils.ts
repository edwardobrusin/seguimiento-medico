import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export const CLINICAL_TIMEZONE = "America/Mexico_City";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatShortTime(timeStr: string | null | undefined): string {
  if (!timeStr) return "--:--";
  return timeStr.slice(0, 5);
}

export function formatDateTimeEs(isoStr: string | null | undefined): string {
  if (!isoStr) return "Sin fecha";
  const date = new Date(isoStr);
  if (Number.isNaN(date.getTime())) return isoStr;
  return new Intl.DateTimeFormat("es-MX", {
    timeZone: CLINICAL_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function formatDateOnlyEs(isoStr: string | null | undefined): string {
  if (!isoStr) return "Sin fecha";
  const trimmed = isoStr.trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const date = isDateOnly
    ? new Date(`${trimmed}T12:00:00Z`)
    : new Date(trimmed);
  if (Number.isNaN(date.getTime())) return isoStr;
  return new Intl.DateTimeFormat("es-MX", {
    timeZone: CLINICAL_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function toLocalDateTimeInput(isoStr: string | null | undefined): string {
  const date = isoStr ? new Date(isoStr) : new Date();
  if (Number.isNaN(date.getTime())) {
    return toLocalDateTimeInput(null);
  }
  const parts = getClinicalDateParts(CLINICAL_TIMEZONE, date);
  const hh = String(parts.hour).padStart(2, "0");
  const mm = String(parts.minute).padStart(2, "0");
  return `${parts.dateStr}T${hh}:${mm}`;
}

export function getLocalDateIso(date: Date = new Date()): string {
  return getClinicalDateParts(CLINICAL_TIMEZONE, date).dateStr;
}

export interface ClinicalDateParts {
  dateStr: string;
  hour: number;
  minute: number;
  totalMinutes: number;
  dayOfWeek: number; // 0 = Domingo ... 6 = Sabado
  isoWeekKey: string;
}

export function getClinicalDateParts(
  timeZone = CLINICAL_TIMEZONE,
  now: Date = new Date()
): ClinicalDateParts {
  const dtf = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const map = new Map<string, string>();
  for (const part of dtf.formatToParts(now)) {
    map.set(part.type, part.value);
  }
  const year = map.get("year") ?? String(now.getUTCFullYear());
  const month = map.get("month") ?? String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = map.get("day") ?? String(now.getUTCDate()).padStart(2, "0");
  const rawHour = Number(map.get("hour") ?? now.getUTCHours());
  const hour = Number.isFinite(rawHour) ? rawHour % 24 : now.getUTCHours();
  const rawMin = Number(map.get("minute") ?? now.getUTCMinutes());
  const minute = Number.isFinite(rawMin) ? rawMin % 60 : now.getUTCMinutes();
  const dateStr = `${year}-${month}-${day}`;

  const noonUtc = new Date(`${dateStr}T12:00:00Z`);
  const dayOfWeek = noonUtc.getUTCDay();

  // ISO week calculation on UTC noon to stay DST-safe
  const isoDayNum = dayOfWeek === 0 ? 7 : dayOfWeek;
  const thursday = new Date(noonUtc.getTime());
  thursday.setUTCDate(thursday.getUTCDate() + 4 - isoDayNum);
  const isoYear = thursday.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1, 12, 0, 0));
  const weekNo = Math.ceil(((thursday.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  const isoWeekKey = `${isoYear}-W${String(weekNo).padStart(2, "0")}`;

  return {
    dateStr,
    hour,
    minute,
    totalMinutes: hour * 60 + minute,
    dayOfWeek,
    isoWeekKey,
  };
}

export function formatCurrencyMxn(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || Number.isNaN(amount)) {
    return "--";
  }
  return new Intl.NumberFormat("es-MX", {
    style: "currency",
    currency: "MXN",
    minimumFractionDigits: 2,
  }).format(amount);
}

export function getDaysUntil(isoStr: string): number {
  const trimmed = isoStr.trim();
  const targetDateStr = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? trimmed
    : (() => {
        const d = new Date(trimmed);
        return Number.isNaN(d.getTime())
          ? trimmed.slice(0, 10)
          : getClinicalDateParts(CLINICAL_TIMEZONE, d).dateStr;
      })();
  const todayDateStr = getClinicalDateParts(CLINICAL_TIMEZONE).dateStr;
  const targetUtc = new Date(`${targetDateStr}T00:00:00Z`).getTime();
  const todayUtc = new Date(`${todayDateStr}T00:00:00Z`).getTime();
  if (Number.isNaN(targetUtc) || Number.isNaN(todayUtc)) return 0;
  return Math.round((targetUtc - todayUtc) / 86400000);
}

export function parseOptionalNumberInput(
  raw: string
): { valid: true; value: number | null } | { valid: false; value: null } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, value: null };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) {
    return { valid: false, value: null };
  }
  return { valid: true, value: n };
}
