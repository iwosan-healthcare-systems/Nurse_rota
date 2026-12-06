// Ward staffing requirements live in each site's scheduling rules (Scheduling
// page → Ward requirements), which the rota engine uses. The wards table keeps
// four legacy minimum columns only as a copy of those rules, refreshed whenever
// the rules are saved, for the dashboard and the built-in generator.

// The legacy columns hold the Monday minimums of the morning and night shifts
// (the Scheduling page also lists each ward's Monday minimum).
function legacyMinimums(configuration, wardId) {
  const shifts = Array.isArray(configuration?.shifts) ? configuration.shifts : [];
  const requirements = Array.isArray(configuration?.requirements) ? configuration.requirements : [];
  const morning = shifts.find((s) => s.code === "M") ?? shifts.find((s) => s.endDayOffset === 0);
  const night = shifts.find((s) => s.code === "N") ?? shifts.find((s) => s.endDayOffset === 1);
  const monday = (shift, category) =>
    (shift &&
      requirements.find(
        (r) =>
          r.wardId === wardId &&
          r.shift === shift.code &&
          r.category === category &&
          r.weekday === 1,
      )?.minimum) ||
    0;
  return {
    min_morning_nurses: monday(morning, "nurse"),
    min_morning_na: monday(morning, "na"),
    min_night_nurses: monday(night, "nurse"),
    min_night_na: monday(night, "na"),
  };
}

// A ward's minimum staff on duty per shift across the week, for viewing on the
// Wards page: the lowest and highest weekday minimum per category. Shifts the
// ward needs nobody for are left out.
function staffingSummary(configuration, wardId) {
  const shifts = Array.isArray(configuration?.shifts) ? configuration.shifts : [];
  const requirements = (
    Array.isArray(configuration?.requirements) ? configuration.requirements : []
  ).filter((r) => r.wardId === wardId);
  return shifts
    .map((s) => {
      const range = (category) => {
        const days = [1, 2, 3, 4, 5, 6, 7].map(
          (weekday) =>
            requirements.find(
              (r) => r.shift === s.code && r.category === category && r.weekday === weekday,
            )?.minimum ?? 0,
        );
        return { min: Math.min(...days), max: Math.max(...days) };
      };
      return { code: s.code, name: s.name, nurse: range("nurse"), na: range("na") };
    })
    .filter((s) => s.nurse.max > 0 || s.na.max > 0);
}

// Refresh the legacy columns of a site's wards from its saved rules.
async function syncWardMinimums(db, legacyFacility, configuration) {
  const { rows } = await db.query("SELECT id FROM wards WHERE facility = $1", [legacyFacility]);
  for (const { id } of rows) {
    const m = legacyMinimums(configuration, id);
    await db.query(
      `UPDATE wards SET min_morning_nurses = $2, min_morning_na = $3,
         min_night_nurses = $4, min_night_na = $5
       WHERE id = $1 AND (min_morning_nurses, min_morning_na, min_night_nurses, min_night_na)
         IS DISTINCT FROM ($2, $3, $4, $5)`,
      [id, m.min_morning_nurses, m.min_morning_na, m.min_night_nurses, m.min_night_na],
    );
  }
}

// A ward deleted or moved to another site leaves that site's rules: its ward
// pattern and requirements are removed, so the rules stay valid for saving.
// Removing a ward's entries changes nothing for the remaining wards, so the
// rules are not re-applied.
async function removeWardFromRules(db, legacyFacility, wardId, userId) {
  if (!legacyFacility) return false;
  const { rows } = await db.query(
    `SELECT v.id, v.status, v.configuration FROM scheduling_config_versions v
     JOIN scheduling_facilities f ON f.id = v.facility_id
     WHERE f.legacy_facility = $1 ORDER BY v.version DESC LIMIT 1 FOR UPDATE OF v`,
    [legacyFacility],
  );
  const latest = rows[0];
  if (!latest) return false;
  const config = latest.configuration;
  const keep = (item) => item.wardId !== wardId;
  const wardPolicies = (config.wardPolicies ?? []).filter(keep);
  const requirements = (config.requirements ?? []).filter(keep);
  if (
    wardPolicies.length === (config.wardPolicies ?? []).length &&
    requirements.length === (config.requirements ?? []).length
  )
    return false;
  if (latest.status !== "draft") {
    const error = new Error(
      "This ward is used by saved scheduling rules that cannot be changed here; edit them on the Scheduling page first",
    );
    error.status = 409;
    throw error;
  }
  await db.query(
    `UPDATE scheduling_config_versions SET configuration = $2::jsonb, revision = revision + 1,
       updated_by = COALESCE($3, updated_by), updated_at = now() WHERE id = $1`,
    [latest.id, JSON.stringify({ ...config, wardPolicies, requirements }), userId ?? null],
  );
  return true;
}

module.exports = { legacyMinimums, staffingSummary, syncWardMinimums, removeWardFromRules };
