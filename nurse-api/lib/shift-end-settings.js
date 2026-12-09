// How shifts end (portal setting shift_end_settings), per hospital.
//   auto   — the system ends every shift at its scheduled end (the original behaviour).
//   manual — staff clock out themselves, also after the scheduled end. A clock-out
//            later than the grace period needs a reason, and the time past the
//            scheduled end is overtime awaiting review. A shift nobody clocks out of
//            is closed at its scheduled end after close_forgotten_after_hours.
const DEFAULT_SHIFT_END_SETTINGS = Object.freeze({
  mode: "auto",
  late_grace_minutes: 15,
  close_forgotten_after_hours: 6,
});
const SHIFT_END_LIMITS = Object.freeze({
  late_grace_minutes: [0, 120],
  close_forgotten_after_hours: [1, 24],
});

const wholeIn = (value, [min, max]) => Number.isInteger(value) && value >= min && value <= max;

function normalizeShiftEndSettings(value) {
  const v = value && typeof value === "object" ? value : {};
  const out = { ...DEFAULT_SHIFT_END_SETTINGS };
  if (v.mode === "auto" || v.mode === "manual") out.mode = v.mode;
  for (const [key, range] of Object.entries(SHIFT_END_LIMITS))
    if (wholeIn(v[key], range)) out[key] = v[key];
  return out;
}

/** Problems with a saved value (empty when valid); every field is required. */
function shiftEndSettingsErrors(value, path = "shift_end") {
  const v = value && typeof value === "object" ? value : {};
  const errors = [];
  if (v.mode !== "auto" && v.mode !== "manual")
    errors.push({ path: `${path}.mode`, message: "Choose automatic or manual" });
  for (const [key, [min, max]] of Object.entries(SHIFT_END_LIMITS))
    if (!wholeIn(v[key], [min, max]))
      errors.push({
        path: `${path}.${key}`,
        message: `Enter a whole number from ${min} to ${max}`,
      });
  return errors;
}

async function getShiftEndSettings(db) {
  const { rows } = await db.query(
    "SELECT value FROM portal_settings WHERE key = 'shift_end_settings'",
  );
  let value = rows[0]?.value;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      value = null;
    }
  }
  return normalizeShiftEndSettings(value);
}

/**
 * A clock-out at `actualMs` against the scheduled end: minutes past the end
 * (overtime) and whether it is late enough to need a reason.
 */
function clockOutReview(expectedEndAt, actualMs, settings) {
  const end = Date.parse(expectedEndAt);
  const overtimeMinutes =
    Number.isFinite(end) && Number.isFinite(actualMs)
      ? Math.max(0, Math.floor((actualMs - end) / 60000))
      : 0;
  const late = overtimeMinutes > settings.late_grace_minutes;
  return { overtimeMinutes: late ? overtimeMinutes : 0, late };
}

module.exports = {
  DEFAULT_SHIFT_END_SETTINGS,
  SHIFT_END_LIMITS,
  normalizeShiftEndSettings,
  shiftEndSettingsErrors,
  getShiftEndSettings,
  clockOutReview,
};
