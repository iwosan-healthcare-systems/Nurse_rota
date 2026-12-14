// Names for the record ids mentioned in audit entries, so the Audit Log page can
// show "Euracare · December 2026" instead of database ids. Stored entries are
// never changed. Every lookup runs in the hospital's own context, so ids from
// another hospital stay unnamed.
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

// Each returns id, label and, where it has them, the dates it covers.
const LOOKUPS = [
  `SELECT id, COALESCE(full_name, email) AS label FROM profiles WHERE id = ANY($1::uuid[])`,
  `SELECT id, name AS label FROM nurses WHERE id = ANY($1::uuid[])`,
  `SELECT id, name AS label FROM wards WHERE id = ANY($1::uuid[])`,
  `SELECT id, legacy_facility AS label FROM scheduling_facilities WHERE id = ANY($1::uuid[])`,
  `SELECT r.id, f.legacy_facility AS label, r.start_date::text AS start, r.end_date::text AS end
     FROM scheduling_runs r JOIN scheduling_facilities f ON f.id = r.facility_id
    WHERE r.id = ANY($1::uuid[])`,
  `SELECT a.id, n.name AS label, a.shift_date::text AS start
     FROM shift_assignments a JOIN nurses n ON n.id = a.nurse_id
    WHERE a.id = ANY($1::uuid[])`,
  `SELECT id, name AS label FROM hospitals WHERE id = ANY($1::uuid[]) AND app_hospital_visible(id)`,
];

// { [id]: { label, start?, end? } } for the ids in these entries.
async function auditRefs(db, rows) {
  const ids = [
    ...new Set(
      rows.flatMap((r) => (r.target ?? "").match(UUID) ?? []).map((id) => id.toLowerCase()),
    ),
  ];
  if (!ids.length) return {};
  const results = await Promise.all(LOOKUPS.map((sql) => db.query(sql, [ids])));
  const refs = {};
  for (const { rows: found } of results)
    for (const { id, label, start, end } of found)
      if (label) refs[id] = { label, ...(start ? { start } : {}), ...(end ? { end } : {}) };
  return refs;
}

module.exports = { auditRefs };
