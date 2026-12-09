import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import ts from "typescript";

// Transpile a src/lib module to a data: URL, pointing its @/lib imports at
// modules already transpiled the same way.
const toUrl = (file, aliases = {}) => {
  let code = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const [from, to] of Object.entries(aliases)) code = code.split(`"${from}"`).join(`"${to}"`);
  return `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
};
const rotaTeams = toUrl("src/lib/rota-teams.ts");
const { shiftMix, noMaleDays, normalizeGenderBalance, GENDER_BALANCE_OFF } = await import(
  toUrl("src/lib/gender-mix.ts", { "@/lib/rota-teams": rotaTeams })
);
const { validateHospitalSetup } = createRequire(import.meta.url)("../nurse-api/lib/hospital-setup");

const staff = [
  { id: "m1", role: "Nurse", gender: "male" },
  { id: "f1", role: "Nurse", gender: "female" },
  { id: "f2", role: "Nurse", gender: "female" },
  { id: "u1", role: "Nurse", gender: null },
  { id: "na", role: "Nursing Assistant", gender: "male" },
];
const dates = ["2026-12-01", "2026-12-02", "2026-12-03"];
const rota = {
  "m1|2026-12-01": "M",
  "f1|2026-12-01": "M",
  "f2|2026-12-01": "N",
  "f1|2026-12-02": "M",
  "u1|2026-12-02": "M",
  "m1|2026-12-02": "OFF",
  "f2|2026-12-03": "LEAVE",
  "na|2026-12-01": "N",
};
const cellOf = (id, date) => (rota[`${id}|${date}`] ? { shift: rota[`${id}|${date}`] } : undefined);

test("counts male, female and not recorded per shift, day shifts first", () => {
  const mix = shiftMix(staff, "nurse", dates, cellOf);
  assert.deepEqual(mix, [
    { code: "M", male: [1, 0, 0], female: [1, 1, 0], unknown: [0, 1, 0] },
    { code: "N", male: [0, 0, 0], female: [1, 0, 0], unknown: [0, 0, 0] },
  ]);
  // Nursing assistants are counted separately; OFF and LEAVE are not duties.
  assert.deepEqual(shiftMix(staff, "na", dates, cellOf), [
    { code: "N", male: [1, 0, 0], female: [0, 0, 0], unknown: [0, 0, 0] },
  ]);
});

test("only shifts where every nurse on duty is female are flagged", () => {
  const [day, night] = shiftMix(staff, "nurse", dates, cellOf);
  // 1 Dec has a male nurse; 2 Dec has someone not recorded, who might be male.
  assert.deepEqual(noMaleDays(day), []);
  // 1 Dec: one female; 2–3 Dec nobody on.
  assert.deepEqual(noMaleDays(night), [0]);
  assert.deepEqual(noMaleDays({ code: "M", male: [0, 0], female: [2, 1], unknown: [0, 1] }), [0]);
});

test("the setting is off unless saved on; missing parts default on", () => {
  assert.deepEqual(normalizeGenderBalance(undefined), GENDER_BALANCE_OFF);
  assert.equal(GENDER_BALANCE_OFF.enabled, false);
  assert.deepEqual(normalizeGenderBalance({ enabled: true, distribution: false }), {
    enabled: true,
    colour_coding: true,
    distribution: false,
    no_male_warning: true,
  });
});

test("hospital setup accepts the gender mix setting only with every part on or off", () => {
  const settingsOf = (rota) => {
    const result = validateHospitalSetup({ rota }, { requireAdmin: false });
    return {
      errors: result.errors
        .map((e) => e.path)
        .filter((path) => path.startsWith("rota.gender_balance")),
      value: Object.fromEntries(result.settings).gender_balance,
    };
  };
  // Left out (older setups and files): nothing is written.
  assert.deepEqual(settingsOf({}), { errors: [], value: undefined });
  const on = { enabled: true, colour_coding: true, distribution: false, no_male_warning: true };
  assert.deepEqual(settingsOf({ gender_balance: on }), { errors: [], value: on });
  assert.deepEqual(settingsOf({ gender_balance: { enabled: true } }).errors.sort(), [
    "rota.gender_balance.colour_coding",
    "rota.gender_balance.distribution",
    "rota.gender_balance.no_male_warning",
  ]);
});
