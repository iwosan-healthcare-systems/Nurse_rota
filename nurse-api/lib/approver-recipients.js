// Who to email/notify for an approval step: whoever holds the permission in this
// hospital, not a fixed role name. Hospitals without a CNO (or that moved an
// approval to another role in Permissions) still get the email.
//
// Roles: the hospital's saved permission matrix (portal_settings.capabilities),
// else the default roles for that permission, limited to roles the hospital has
// enabled. Administrators are included only when no other enabled role holds
// it, so a step never goes unannounced. Users given the permission individually
// (user_capability_overrides) are included too. Mirrors src/lib/approver-name.ts.

async function approverRoles(db, capKey, fallbackRoles) {
  const { rows } = await db.query("SELECT value FROM portal_settings WHERE key = 'capabilities'");
  const caps = Array.isArray(rows[0]?.value) ? rows[0].value : [];
  const entry = caps.find((c) => c?.key === capKey);
  const holders = (Array.isArray(entry?.roles) ? entry.roles : fallbackRoles).filter(
    (r) => r !== "admin",
  );
  if (holders.length) {
    const { rows: enabled } = await db.query(
      "SELECT r AS key FROM unnest($1::text[]) AS r WHERE app_role_enabled(r)",
      [holders],
    );
    if (enabled.length) return enabled.map((r) => r.key);
  }
  return ["admin"];
}

/** Active profiles ({id, email, full_name}) who should act on `capKey`. */
async function activeApprovers(db, capKey, fallbackRoles, { excludeProfileId = null } = {}) {
  const roles = await approverRoles(db, capKey, fallbackRoles);
  const { rows } = await db.query(
    `SELECT DISTINCT p.id, p.email, p.full_name
       FROM profiles p
      WHERE p.is_active = true
        AND p.id IS DISTINCT FROM $3::uuid
        AND (
          EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = p.id AND ur.role::text = ANY($1::text[]))
          OR EXISTS (SELECT 1 FROM user_capability_overrides o
                      WHERE o.user_id = p.id AND o.capability_key = $2)
        )`,
    [roles, capKey, excludeProfileId],
  );
  return rows;
}

/**
 * A recipient role list with "cno" standing for "whoever holds capKey": the CNO
 * where it holds the permission, otherwise the role(s) that do.
 */
async function withApproverRoles(db, roles, capKey, fallbackRoles = ["admin", "cno"]) {
  if (!roles.includes("cno")) return roles;
  const approvers = await approverRoles(db, capKey, fallbackRoles);
  return [...new Set([...roles.filter((r) => r !== "cno"), ...approvers])];
}

module.exports = { approverRoles, activeApprovers, withApproverRoles };
