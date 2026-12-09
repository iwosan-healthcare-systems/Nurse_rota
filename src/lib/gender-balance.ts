import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { GENDER_BALANCE_OFF, normalizeGenderBalance } from "@/lib/gender-mix";

export * from "@/lib/gender-mix";

export const GENDER_BALANCE_QUERY_KEY = ["portal-setting", "gender_balance"] as const;

/** This hospital's setting; off until an administrator turns it on. */
export function useGenderBalance() {
  const { data } = useQuery({
    queryKey: GENDER_BALANCE_QUERY_KEY,
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      try {
        const { value } = await api.get<{ value?: unknown }>("/portal-settings/gender_balance");
        return normalizeGenderBalance(value);
      } catch {
        return GENDER_BALANCE_OFF;
      }
    },
  });
  const s = data ?? GENDER_BALANCE_OFF;
  return {
    settings: s,
    colourCoding: s.enabled && s.colour_coding,
    distribution: s.enabled && s.distribution,
    noMaleWarning: s.enabled && s.no_male_warning,
  };
}
