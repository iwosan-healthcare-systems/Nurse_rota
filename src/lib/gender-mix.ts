import { categoryOf, dutyPeriod, type StaffCategory } from "@/lib/rota-teams";

/**
 * Optional gender-mix rota features (portal setting `gender_balance`). A
 * hospital can leave them off entirely; when on, each part can be chosen.
 */
export type GenderBalance = {
  enabled: boolean;
  /** Colour staff names on the rota by gender. */
  colour_coding: boolean;
  /** Male : female count per shift under each team. */
  distribution: boolean;
  /** Warn the nurse manager about shifts with no male nurse. */
  no_male_warning: boolean;
};

export const GENDER_BALANCE_OFF: GenderBalance = {
  enabled: false,
  colour_coding: true,
  distribution: true,
  no_male_warning: true,
};

export const GENDER_BALANCE_PARTS: {
  key: Exclude<keyof GenderBalance, "enabled">;
  label: string;
  hint: string;
}[] = [
  {
    key: "colour_coding",
    label: "Colour-code male and female staff",
    hint: "Staff names on the rota are coloured blue (male) or pink (female).",
  },
  {
    key: "distribution",
    label: "Show the male : female split for each shift",
    hint: "A count under each ward's staff, for every shift and day.",
  },
  {
    key: "no_male_warning",
    label: "Warn when a shift has no male nurse",
    hint: "Highlights those shifts and lists them for the nurse manager to review.",
  },
];

export function normalizeGenderBalance(value: unknown): GenderBalance {
  const v = value && typeof value === "object" ? (value as Partial<GenderBalance>) : {};
  const flag = (key: keyof GenderBalance) =>
    typeof v[key] === "boolean" ? (v[key] as boolean) : GENDER_BALANCE_OFF[key];
  return {
    enabled: flag("enabled"),
    colour_coding: flag("colour_coding"),
    distribution: flag("distribution"),
    no_male_warning: flag("no_male_warning"),
  };
}

export type Gender = "male" | "female";
export const genderOf = (value: unknown): Gender | null =>
  value === "male" || value === "female" ? value : null;

export const GENDER_LABELS: Record<Gender, string> = { male: "Male", female: "Female" };

/** Name colouring for the rota (left bar on the name cell, plus a dot in the legend). */
export const GENDER_STYLE: Record<Gender, { bar: string; dot: string; text: string }> = {
  male: {
    bar: "border-l-4 border-l-sky-500",
    dot: "bg-sky-500",
    text: "text-sky-700 dark:text-sky-300",
  },
  female: {
    bar: "border-l-4 border-l-pink-500",
    dot: "bg-pink-500",
    text: "text-pink-700 dark:text-pink-300",
  },
};

type MixCell = Parameters<typeof dutyPeriod>[0] & { shift: string };

/** One shift's male / female / not-recorded counts on each date (index = date). */
export type ShiftMix = {
  code: string;
  male: number[];
  female: number[];
  unknown: number[];
};

/**
 * Who is on each shift, by gender, for one category of staff. Shifts are listed
 * in the order they first appear in a day (day shifts before night shifts).
 */
export function shiftMix<C extends MixCell | undefined>(
  staff: { id: string; role: string; gender?: unknown }[],
  category: StaffCategory,
  dates: string[],
  cellOf: (staffId: string, date: string) => C,
): ShiftMix[] {
  const byCode = new Map<string, ShiftMix & { night: boolean }>();
  for (const person of staff) {
    if (categoryOf(person.role) !== category) continue;
    const gender = genderOf(person.gender);
    dates.forEach((date, i) => {
      const cell = cellOf(person.id, date);
      const period = dutyPeriod(cell);
      if (!cell || !period) return;
      let mix = byCode.get(cell.shift);
      if (!mix) {
        mix = {
          code: cell.shift,
          night: period === "night",
          male: dates.map(() => 0),
          female: dates.map(() => 0),
          unknown: dates.map(() => 0),
        };
        byCode.set(cell.shift, mix);
      }
      mix[gender ?? "unknown"][i]++;
    });
  }
  return [...byCode.values()]
    .sort((a, b) => Number(a.night) - Number(b.night) || a.code.localeCompare(b.code))
    .map((m) => ({ code: m.code, male: m.male, female: m.female, unknown: m.unknown }));
}

/**
 * Dates (indexes) where a shift has nurses on duty and all of them are female.
 * Anyone on duty without a recorded gender might be male, so those days aren't
 * flagged (the Staff page asks for the missing genders instead).
 */
export const noMaleDays = (mix: ShiftMix) =>
  mix.male.flatMap((m, i) => (m === 0 && mix.unknown[i] === 0 && mix.female[i] > 0 ? [i] : []));
