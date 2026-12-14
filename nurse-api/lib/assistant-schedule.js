// Nursing assistants are scheduled with their ward, or, where a site chooses
// (Scheduling → Staff roles), on one separate schedule for the whole site: their
// roles are then facility-wide and grouped under "na".
function assistantsSeparate(configuration) {
  const roles = (configuration?.roles ?? []).filter((r) => r.category === "na");
  return roles.length > 0 && roles.every((r) => r.scope === "facility");
}

// Wards' nursing assistant requirements are kept in the saved rules while the
// assistants are on a separate schedule (so switching back restores them), but
// no ward is checked against them.
function activeRequirements(configuration) {
  const requirements = Array.isArray(configuration?.requirements) ? configuration.requirements : [];
  return assistantsSeparate(configuration)
    ? requirements.filter((r) => r.category !== "na")
    : requirements;
}

module.exports = { assistantsSeparate, activeRequirements };
