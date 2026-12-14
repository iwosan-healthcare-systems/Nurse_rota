// Nursing assistants are scheduled with their ward, or, where a site chooses
// (Scheduling → Staff roles), on one separate schedule for the whole site: their
// roles are then facility-wide and grouped under "na".

// Roles made facility-wide before the separate schedule existed lost their "na"
// category, so assistants are also recognised by name.
const isAssistantRole = (role) =>
  role.category === "na" || /nurs(e|ing)\s*assistant/i.test(role.name ?? "");

// A ward's nursing assistant minimums apply only while an assistant role is tied
// to wards. They stay in the saved rules otherwise, so switching back restores them.
function activeRequirements(configuration) {
  const requirements = Array.isArray(configuration?.requirements) ? configuration.requirements : [];
  const tied = (configuration?.roles ?? []).some((r) => r.category === "na" && r.scope === "ward");
  return tied ? requirements : requirements.filter((r) => r.category !== "na");
}

module.exports = { isAssistantRole, activeRequirements };
