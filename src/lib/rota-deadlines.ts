import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";

/** Days before a rota period starts for each lifecycle step, set per hospital
 * (System Settings → Rota Deadlines; nurse-api/lib/rota-deadline-settings.js). */
export type RotaDeadlines = {
  leave_closure_days: number;
  generate_days: number;
  edit_close_days: number;
  publish_deadline_days: number;
  revert_grace_days: number;
};

export const DEFAULT_ROTA_DEADLINES: RotaDeadlines = {
  leave_closure_days: 21,
  generate_days: 19,
  edit_close_days: 17,
  publish_deadline_days: 14,
  revert_grace_days: 2,
};

export const ROTA_DEADLINES_QUERY_KEY = ["portal-setting", "rota_deadlines"] as const;

/** This hospital's deadlines, or null until they are loaded, so a screen never
 * shows the built-in days for a hospital that set its own. */
export function useRotaDeadlines(): RotaDeadlines | null {
  const { data } = useQuery({
    queryKey: ROTA_DEADLINES_QUERY_KEY,
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      try {
        const { value } = await api.get<{ value?: Partial<RotaDeadlines> }>(
          "/portal-settings/rota_deadlines",
        );
        return { ...DEFAULT_ROTA_DEADLINES, ...value };
      } catch {
        return DEFAULT_ROTA_DEADLINES;
      }
    },
  });
  return data ?? null;
}

/** "19 days before the period starts". */
export const daysBefore = (days: number) =>
  `${days} day${days === 1 ? "" : "s"} before the period starts`;

/** " (19 days before the period starts)", or nothing while loading. */
export const daysBeforeNote = (days: number | undefined) =>
  days === undefined ? "" : ` (${daysBefore(days)})`;
