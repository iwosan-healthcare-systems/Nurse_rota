import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";

/**
 * How shifts end (portal setting `shift_end_settings`; nurse-api/lib/shift-end-settings.js).
 * auto: the system ends every shift at its scheduled end.
 * manual: staff clock out themselves; a late clock-out needs a reason and the
 * time past the scheduled end is overtime for review.
 */
export type ShiftEndSettings = {
  mode: "auto" | "manual";
  /** Minutes after the scheduled end before a clock-out counts as late. */
  late_grace_minutes: number;
  /** Manual mode: close a shift nobody clocked out of this many hours after its end. */
  close_forgotten_after_hours: number;
};

export const SHIFT_END_DEFAULTS: ShiftEndSettings = {
  mode: "auto",
  late_grace_minutes: 15,
  close_forgotten_after_hours: 6,
};
export const SHIFT_END_LIMITS = {
  late_grace_minutes: [0, 120],
  close_forgotten_after_hours: [1, 24],
} as const;

const wholeIn = (v: unknown, [min, max]: readonly [number, number]) =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

export function normalizeShiftEndSettings(value: unknown): ShiftEndSettings {
  const v = value && typeof value === "object" ? (value as Partial<ShiftEndSettings>) : {};
  return {
    mode: v.mode === "manual" || v.mode === "auto" ? v.mode : SHIFT_END_DEFAULTS.mode,
    late_grace_minutes: wholeIn(v.late_grace_minutes, SHIFT_END_LIMITS.late_grace_minutes)
      ? v.late_grace_minutes!
      : SHIFT_END_DEFAULTS.late_grace_minutes,
    close_forgotten_after_hours: wholeIn(
      v.close_forgotten_after_hours,
      SHIFT_END_LIMITS.close_forgotten_after_hours,
    )
      ? v.close_forgotten_after_hours!
      : SHIFT_END_DEFAULTS.close_forgotten_after_hours,
  };
}

export const SHIFT_END_QUERY_KEY = ["portal-setting", "shift_end_settings"] as const;

/** This hospital's setting; automatic until an administrator chooses manual. */
export function useShiftEndSettings() {
  const { data, isLoading } = useQuery({
    queryKey: SHIFT_END_QUERY_KEY,
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      try {
        const { value } = await api.get<{ value?: unknown }>("/portal-settings/shift_end_settings");
        return normalizeShiftEndSettings(value);
      } catch {
        return SHIFT_END_DEFAULTS;
      }
    },
  });
  return { settings: data ?? SHIFT_END_DEFAULTS, isLoading };
}

/** Whole minutes past the scheduled end (0 before it). */
export const minutesPastEnd = (expectedEndAt: string, now: Date) =>
  Math.max(0, Math.floor((now.getTime() - Date.parse(expectedEndAt)) / 60000));

/** "1 h 25 min", "40 min". */
export function fmtMinutes(total: number) {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
}

// Form draft (text inputs) for the settings screens.
export type ShiftEndDraft = { mode: ShiftEndSettings["mode"]; grace: string; forgotten: string };
export const shiftEndDraft = (s: ShiftEndSettings): ShiftEndDraft => ({
  mode: s.mode,
  grace: String(s.late_grace_minutes),
  forgotten: String(s.close_forgotten_after_hours),
});
const whole = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v) : NaN);
const inRange = (v: string, [min, max]: readonly [number, number]) => {
  const n = whole(v);
  return Number.isInteger(n) && n >= min && n <= max;
};

/** Draft (text inputs) → saved value, or null while a number is out of range. */
export function shiftEndFromDraft(d: ShiftEndDraft): ShiftEndSettings | null {
  if (
    !inRange(d.grace, SHIFT_END_LIMITS.late_grace_minutes) ||
    !inRange(d.forgotten, SHIFT_END_LIMITS.close_forgotten_after_hours)
  )
    return null;
  return {
    mode: d.mode,
    late_grace_minutes: whole(d.grace),
    close_forgotten_after_hours: whole(d.forgotten),
  };
}
