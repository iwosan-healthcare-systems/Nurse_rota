// The shifts listed above the rota: each site's own codes, names and times.
import { SHIFT_TIMES } from "@/lib/auto-schedule";

export type LegendShift = {
  code: string;
  name: string;
  start: string;
  end: string;
  /** Set when sites differ, so the same code can be shown per site. */
  site?: string;
};
export type SiteRules = {
  facility: string;
  /** The site's shifts for the period; null without saved scheduling rules. */
  shifts: LegendShift[] | null;
  builtInAllowed?: boolean;
};

const BUILT_IN: LegendShift[] = Object.entries(SHIFT_TIMES).map(([code, s]) => ({
  code,
  name: s.label,
  start: s.start,
  end: s.end,
}));

/**
 * Shifts for the legend. Times saved with the displayed rota win over the
 * site's rules, so a past month keeps the times it was worked with; cells
 * without saved times only add codes the rules do not list. Built-in
 * times appear only where the built-in generator applies (Lagoon without saved
 * rules). A code whose name or times differ between sites is listed per site.
 */
export function legendShifts(
  sites: SiteRules[],
  onRota: (LegendShift & { facility: string; saved: boolean })[],
): LegendShift[] {
  const bySite = new Map<string, Map<string, LegendShift>>();
  const add = (facility: string, { code, name, start, end }: LegendShift) => {
    const shifts = bySite.get(facility) ?? new Map<string, LegendShift>();
    shifts.set(code, { code, name, start, end });
    bySite.set(facility, shifts);
  };
  for (const site of sites)
    for (const shift of site.shifts ?? (site.builtInAllowed ? BUILT_IN : []))
      add(site.facility, shift);
  for (const shift of onRota)
    if (shift.saved || !bySite.get(shift.facility)?.has(shift.code)) add(shift.facility, shift);

  const codes = [...new Set([...bySite.values()].flatMap((shifts) => [...shifts.keys()]))];
  return codes.flatMap((code) => {
    const versions = [...bySite].flatMap(([site, shifts]) => {
      const shift = shifts.get(code);
      return shift ? [{ ...shift, site }] : [];
    });
    const { site: _site, ...first } = versions[0];
    const same = versions.every(
      (v) => v.name === first.name && v.start === first.start && v.end === first.end,
    );
    return same ? [first] : versions;
  });
}
