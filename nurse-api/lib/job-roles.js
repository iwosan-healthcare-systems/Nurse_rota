// The job roles staff can be given at each site (Staff page). A hospital chooses
// the roles it uses (hospital_roles); a site's scheduling rules list the job roles
// it schedules, including variants such as "Porter - Day".
const { usesLagoonDefaults } = require("./hospital-defaults");

// Job role → the hospital role it belongs to (see jobRoleToAppRole in routes/auth.js).
const HOSPITAL_ROLE = [
  [/^surgical\s*nurse/i, "surgical_nurse"],
  [/^nurs(e|ing)\s*assistant/i, "nursing_assistant"],
  [/^porter/i, "porter"],
  [/^(chief\s*)?matron$/i, "chief_matron"],
  [/^(head|coverage)\s*nurse/i, "head_nurse"],
  [/^nurse$/i, "nurse"],
];
const hospitalRoleOf = (jobRole) =>
  HOSPITAL_ROLE.find(([pattern]) => pattern.test(jobRole.trim()))?.[1] ?? null;

// Lagoon's job roles, used until a site saves scheduling rules.
const LAGOON_ROLES = [
  "Nurse",
  "Surgical Nurse",
  "Surgical Nurse - Day",
  "Matron",
  "Coverage Nurse",
  "Coverage Nurse - Day",
  "Nurse Intern",
  "Nursing Assistant",
  "Nursing Assistant - Day",
  "Porter",
  "Porter - Day",
];
const BASIC_ROLES = [
  "Nurse",
  "Surgical Nurse",
  "Matron",
  "Head Nurse",
  "Nursing Assistant",
  "Porter",
];

/**
 * { default: [role], sites: { [facility]: { active: [role], unscheduled: [role] } } }
 * active: roles to offer. unscheduled: roles the hospital uses that the site's
 * rules do not schedule yet; staff given one would stop its rota generating, so
 * they are shown but cannot be chosen until added in Scheduling → Staff roles.
 * default: for staff without a site, and sites without saved rules.
 */
async function jobRoles(db) {
  const { rows: enabledRows } = await db.query(
    `SELECT r.key, r.label, r.is_system, app_current_hospital() AS hospital_id
     FROM roles r WHERE app_role_enabled(r.key) ORDER BY r.label`,
  );
  const enabled = new Set(enabledRows.map((r) => r.key));
  const used = (role) => {
    const key = hospitalRoleOf(role);
    return !key || enabled.has(key);
  };
  const lagoon = usesLagoonDefaults(enabledRows[0]?.hospital_id);
  const base = lagoon ? LAGOON_ROLES.filter(used) : BASIC_ROLES.filter(used);
  const { rows: rules } = await db.query(
    `SELECT f.legacy_facility AS facility, v.configuration->'roles' AS roles
     FROM scheduling_facilities f
     JOIN LATERAL (SELECT configuration FROM scheduling_config_versions
                   WHERE facility_id = f.id ORDER BY version DESC LIMIT 1) v ON true`,
  );
  const sites = {};
  for (const { facility, roles } of rules) {
    const active = (roles ?? []).map((r) => r.name).filter(used);
    const covered = new Set(active.map((r) => hospitalRoleOf(r)));
    sites[facility] = {
      active,
      unscheduled: BASIC_ROLES.filter((r) => used(r) && !covered.has(hospitalRoleOf(r))),
    };
  }
  return { default: base, sites };
}

module.exports = { jobRoles, hospitalRoleOf };
