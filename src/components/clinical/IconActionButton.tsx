"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Loader2, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export type IconActionTone =
  | "primary"
  | "success"
  | "warn"
  | "neutral"
  | "danger"
  | "info";

interface IconActionButtonProps {
  icon: LucideIcon;
  label: string;
  onClick?: () => void;
  tone?: IconActionTone;
  disabled?: boolean;
  loading?: boolean;
  active?: boolean;
  badgeDot?: boolean;
  shortLabel?: string;
  type?: "button" | "submit";
  className?: string;
}

const TONE_CLASSES: Record<IconActionTone, string> = {
  primary:
    "bg-[#0E7490] border-[#0E7490] text-white hover:bg-[#155E75] hover:border-[#155E75]",
  success:
    "bg-[#ECFDF5] border-[#A7F3D0] text-[#065F46] hover:bg-[#D1FAE5] hover:border-[#6EE7B7]",
  warn: "bg-[#FFFBEB] border-[#F59E0B] text-[#92400E] hover:bg-[#FEF3C7]",
  info: "bg-[#ECFEFF] border-[#A5F3FC] text-[#164E63] hover:bg-[#CFFAFE]",
  neutral:
    "bg-white border-[#CBD5E1] text-[#334155] hover:bg-[#F1F5F9] hover:text-[#0F172A]",
  danger:
    "bg-white border-[#FECACA] text-[#991B1B] hover:bg-[#FEF2F2] hover:border-[#F87171]",
};

const TOOLTIP_GAP = 8;
const VIEWPORT_MARGIN = 8;

interface TooltipCoords {
  top: number;
  left: number;
  placement: "top" | "bottom";
}

export function IconActionButton({
  icon: Icon,
  label,
  onClick,
  tone = "neutral",
  disabled = false,
  loading = false,
  active = false,
  badgeDot = false,
  shortLabel,
  type = "button",
  className,
}: IconActionButtonProps) {
  const tooltipId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<TooltipCoords | null>(null);

  const hideTooltip = useCallback(() => {
    setOpen(false);
    setCoords(null);
  }, []);

  const showTooltip = useCallback(() => {
    if (disabled || loading || !buttonRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    const initialTop = rect.top - TOOLTIP_GAP;
    const initialLeft = Math.max(
      VIEWPORT_MARGIN,
      Math.min(window.innerWidth - VIEWPORT_MARGIN, rect.left + rect.width / 2)
    );
    setCoords({ top: initialTop, left: initialLeft, placement: "top" });
    setOpen(true);
  }, [disabled, loading]);

  useLayoutEffect(() => {
    if (!open || !buttonRef.current || !tooltipRef.current) return;
    const btnRect = buttonRef.current.getBoundingClientRect();
    const ttRect = tooltipRef.current.getBoundingClientRect();

    const fitsAbove = btnRect.top - TOOLTIP_GAP - ttRect.height >= VIEWPORT_MARGIN;
    const placement: "top" | "bottom" = fitsAbove ? "top" : "bottom";
    const top = fitsAbove
      ? btnRect.top - TOOLTIP_GAP - ttRect.height
      : btnRect.bottom + TOOLTIP_GAP;

    const idealLeft = btnRect.left + btnRect.width / 2 - ttRect.width / 2;
    const maxLeft = Math.max(
      VIEWPORT_MARGIN,
      window.innerWidth - ttRect.width - VIEWPORT_MARGIN
    );
    const left = Math.max(VIEWPORT_MARGIN, Math.min(maxLeft, idealLeft));

    setCoords({ top, left, placement });
  }, [open, label]);

  useEffect(() => {
    if (!open) return;
    const handleDismiss = () => hideTooltip();
    window.addEventListener("scroll", handleDismiss, {
      capture: true,
      passive: true,
    });
    window.addEventListener("resize", handleDismiss, { passive: true });
    return () => {
      window.removeEventListener("scroll", handleDismiss, true);
      window.removeEventListener("resize", handleDismiss);
    };
  }, [open, hideTooltip]);

  useEffect(() => {
    if (disabled || loading) {
      hideTooltip();
    }
  }, [disabled, loading, hideTooltip]);

  return (
    <>
      <button
        ref={buttonRef}
        type={type}
        onClick={() => {
          hideTooltip();
          onClick?.();
        }}
        onMouseEnter={showTooltip}
        onMouseLeave={hideTooltip}
        onFocus={showTooltip}
        onBlur={hideTooltip}
        disabled={disabled || loading}
        aria-label={label}
        aria-describedby={open ? tooltipId : undefined}
        aria-pressed={active || undefined}
        className={cn(
          "clinical-icon-btn border font-medium select-none",
          shortLabel ? "px-3 gap-1.5" : "w-[44px]",
          TONE_CLASSES[tone],
          active && "ring-2 ring-[#0891B2] ring-offset-1",
          className
        )}
      >
        {loading ? (
          <Loader2
            className="w-[18px] h-[18px] animate-spin"
            strokeWidth={2}
            aria-hidden="true"
          />
        ) : (
          <Icon
            className="w-[18px] h-[18px] shrink-0"
            strokeWidth={1.85}
            aria-hidden="true"
          />
        )}
        {shortLabel && (
          <span className="text-[13px] font-semibold whitespace-nowrap">
            {shortLabel}
          </span>
        )}
        {badgeDot && (
          <span
            className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-[#D97706] border-2 border-white"
            aria-hidden="true"
          />
        )}
      </button>
      {open &&
        coords &&
        typeof document !== "undefined" &&
        createPortal(
          <span
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            data-placement={coords.placement}
            className="clinical-tooltip"
            style={{
              top: `${coords.top}px`,
              left: `${coords.left}px`,
            }}
          >
            {label}
          </span>,
          document.body
        )}
    </>
  );
}
