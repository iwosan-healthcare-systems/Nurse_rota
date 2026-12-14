import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
const js = (file) =>
  ts.transpileModule(readFileSync(new URL(`../src/lib/${file}.ts`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const url = (code) => `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
const { legendShifts } = await import(
  url(js("shift-legend").replace('"@/lib/auto-schedule"', JSON.stringify(url(js("auto-schedule")))))
);
const shift = (code, start, end, name = code) => ({ code, name, start, end });

test("the legend shows the hospital's own shifts and times", () => {
  const day = shift("M", "07:00", "15:00", "Early");
  const eve = shift("EVE", "15:00", "22:00", "Evening");
  assert.deepEqual(legendShifts([{ facility: "A", shifts: [day, eve] }], []), [day, eve]);
});

test("built-in times appear only where the built-in generator applies", () => {
  assert.deepEqual(legendShifts([{ facility: "A", shifts: null }], []), []);
  const lagoon = legendShifts([{ facility: "A", shifts: null, builtInAllowed: true }], []);
  assert.deepEqual(
    lagoon.find((s) => s.code === "M"),
    shift("M", "08:00", "17:00", "Morning"),
  );
});

test("times saved with the displayed rota win over later rules", () => {
  const site = [{ facility: "A", shifts: [shift("M", "07:00", "15:00")] }];
  const old = { ...shift("M", "08:00", "17:00"), facility: "A" };
  assert.equal(legendShifts(site, [{ ...old, saved: true }])[0].start, "08:00");
  assert.equal(legendShifts(site, [{ ...old, saved: false }])[0].start, "07:00");
});

test("a code that differs between sites is listed per site", () => {
  const n = shift("N", "20:00", "08:00");
  const result = legendShifts(
    [
      { facility: "A", shifts: [shift("M", "07:00", "15:00"), n] },
      { facility: "B", shifts: [shift("M", "08:00", "17:00"), n] },
    ],
    [],
  );
  assert.deepEqual(
    result.map((s) => [s.code, s.site, s.start]),
    [
      ["M", "A", "07:00"],
      ["M", "B", "08:00"],
      ["N", undefined, "20:00"],
    ],
  );
});
