import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const {
  DEFAULT_SHIFT_END_SETTINGS,
  normalizeShiftEndSettings,
  shiftEndSettingsErrors,
  clockOutReview,
} = createRequire(import.meta.url)("../nurse-api/lib/shift-end-settings");

test("shifts end automatically unless a hospital chooses manual clock-out", () => {
  assert.deepEqual(normalizeShiftEndSettings(undefined), DEFAULT_SHIFT_END_SETTINGS);
  assert.equal(DEFAULT_SHIFT_END_SETTINGS.mode, "auto");
  assert.deepEqual(
    normalizeShiftEndSettings({
      mode: "manual",
      late_grace_minutes: 0,
      close_forgotten_after_hours: 99,
    }),
    { mode: "manual", late_grace_minutes: 0, close_forgotten_after_hours: 6 },
  );
});

test("saved settings need a mode and whole numbers in range", () => {
  assert.deepEqual(
    shiftEndSettingsErrors({
      mode: "manual",
      late_grace_minutes: 15,
      close_forgotten_after_hours: 6,
    }),
    [],
  );
  assert.deepEqual(
    shiftEndSettingsErrors({
      mode: "later",
      late_grace_minutes: 121,
      close_forgotten_after_hours: 1.5,
    }).map((e) => e.path),
    ["shift_end.mode", "shift_end.late_grace_minutes", "shift_end.close_forgotten_after_hours"],
  );
});

test("a clock-out past the grace period is late; overtime counts from the scheduled end", () => {
  const settings = { mode: "manual", late_grace_minutes: 15, close_forgotten_after_hours: 6 };
  const end = "2026-12-01T16:00:00.000Z";
  const at = (minutes) => Date.parse(end) + minutes * 60000;
  assert.deepEqual(clockOutReview(end, at(-30), settings), { overtimeMinutes: 0, late: false });
  assert.deepEqual(clockOutReview(end, at(15), settings), { overtimeMinutes: 0, late: false });
  assert.deepEqual(clockOutReview(end, at(16.5), settings), { overtimeMinutes: 16, late: true });
  assert.deepEqual(clockOutReview(end, at(95), { ...settings, late_grace_minutes: 0 }), {
    overtimeMinutes: 95,
    late: true,
  });
});
