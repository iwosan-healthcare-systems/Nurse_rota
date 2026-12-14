// Facility-wide scheduling groups (matron, head/coverage, porter, intern, and
// nursing assistants ("na") where a site schedules them separately) for a staff role. An activated configuration's role approvalGroup is authoritative;
// facilities without one keep the legacy role-name matching.
const legacy = require("./auto-schedule.generated");
const { isAssistantRole } = require("./assistant-schedule");

function legacyRoleGroup(role) {
  if (legacy.isMatron(role)) return "matron";
  if (legacy.isGlobalHead(role)) return "head";
  if (legacy.isPorterType(role)) return "porter";
  if (legacy.isInternType(role)) return "intern";
  return null;
}

function snapshotRoleGroups(configuration) {
  const groups = {};
  for (const role of configuration?.roles ?? []) {
    // Assistants not tied to a ward always have their own rota.
    const separate = role.scope === "facility" && isAssistantRole(role);
    groups[role.name.trim().toLowerCase()] =
      role.approvalGroup !== "ward" ? role.approvalGroup : separate ? "na" : null;
  }
  return groups;
}

// { [legacy facility name]: { [lowercased role name]: group|null } } for every
// facility whose configuration is active on `date`.
async function activeRoleGroups(db, date) {
  // Required lazily: scheduling-policy itself uses this module's resolvers.
  const { policyAt } = require("./scheduling-policy");
  const { rows: facilities } = await db.query(
    "SELECT id,legacy_facility FROM scheduling_facilities ORDER BY legacy_facility",
  );
  const result = {};
  for (const facility of facilities) {
    const policy = await policyAt(db, facility.id, date);
    if (policy?.state !== "active") continue;
    const {
      rows: [run],
    } = await db.query("SELECT configuration_snapshot FROM scheduling_runs WHERE id=$1", [
      policy.source_run_id,
    ]);
    if (run) result[facility.legacy_facility] = snapshotRoleGroups(run.configuration_snapshot);
  }
  return result;
}

// How each facility's groups changed over time, newest first, so a rota period
// is grouped by the rules it was made with: { [facility]: [{ from, roles }] }.
async function roleGroupTimeline(db) {
  const { rows } = await db.query(
    "SELECT DISTINCT effective_from::text AS from FROM scheduling_policy_events ORDER BY 1",
  );
  const result = {};
  for (const { from } of rows) {
    const groups = await activeRoleGroups(db, from);
    for (const facility of new Set([...Object.keys(result), ...Object.keys(groups)])) {
      const entries = (result[facility] ??= []);
      const roles = groups[facility] ?? null;
      if (JSON.stringify(entries[0]?.roles ?? null) !== JSON.stringify(roles))
        entries.unshift({ from, roles });
    }
  }
  return result;
}

// The facility-wide group of a cell that has no ward, as (role, facility) => key.
// The site's scheduling rules decide, then the role's name. Nursing assistants
// normally belong to a ward, so a ward-less one is on a separate schedule.
async function unitGroupResolver(db) {
  const groupOf = roleGroupResolver(await activeRoleGroups(db, "9999-12-31"));
  return (role, facility) => {
    if (!role) return null;
    return groupOf(role, facility) ?? (legacy.isNAType(role) ? "na" : null);
  };
}

const ROLE_GROUP_LABELS = {
  matron: "Matron",
  head: "Coverage Nurse",
  porter: "Porter",
  intern: "Nurse Intern",
  na: "Nursing Assistant",
};

function roleGroupResolver(groups) {
  return (role, facility) => {
    const configured = groups[facility];
    const key = String(role ?? "")
      .trim()
      .toLowerCase();
    if (configured && Object.hasOwn(configured, key)) return configured[key];
    return legacyRoleGroup(role);
  };
}

module.exports = {
  legacyRoleGroup,
  snapshotRoleGroups,
  activeRoleGroups,
  roleGroupTimeline,
  roleGroupResolver,
  unitGroupResolver,
  ROLE_GROUP_LABELS,
};
