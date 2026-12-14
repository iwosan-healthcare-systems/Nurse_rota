// Copy a hospital's setup between environments (for example from test to live)
// as one JSON file. The file carries configuration only: the setup wizard's
// settings, roles, wards (names and sites; their staffing is in the scheduling
// rules), each site's scheduling rules and role leave entitlements. Staff,
// accounts, rotas, leave and attendance are never included.
// Database ids differ between environments, so wards are referred to by name.
const crypto = require("crypto");
const { merge, equal, conflictKey } = require("./three-way-merge");
const { cleanQuestions } = require("./locum-questions");
const FORMAT = "nrota-hospital-setup";
const VERSION = 1;

class TransferError extends Error {
  constructor(status, message, errors, conflicts) {
    super(message);
    this.status = status;
    this.errors = errors;
    this.conflicts = conflicts;
  }
}

const obj = (v) => v && typeof v === "object" && !Array.isArray(v);
const parse = (value) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

// Replace ward ids with ward names in a scheduling configuration, or back.
function mapWards(configuration, from, toField, fromField, missing) {
  const swap = (item) => {
    const { [fromField]: ref, ...rest } = item;
    const value = from(ref);
    if (value === undefined) missing.add(String(ref));
    return { ...rest, [toField]: value };
  };
  return {
    ...configuration,
    wardPolicies: (configuration.wardPolicies ?? []).map(swap),
    requirements: (configuration.requirements ?? []).map(swap),
  };
}

// Everything needed to rebuild the hospital's setup elsewhere. Runs in the
// hospital's own context (row-level security limits every read to it).
async function exportSetup(db, hospitalId, setupKeys) {
  const {
    rows: [hospital],
  } = await db.query("SELECT id, name, logo FROM hospitals WHERE id = $1", [hospitalId]);
  if (!hospital) throw new TransferError(404, "Hospital not found");
  const [roles, settings, wards, facilities, entitlements] = await Promise.all([
    db.query(
      `SELECT r.key, r.label, r.description, r.is_system, r.hospital_id = $1 AS own
       FROM hospital_roles hr JOIN roles r ON r.key = hr.role_key
       WHERE hr.hospital_id = $1 AND hr.role_key <> 'admin' ORDER BY r.key`,
      [hospitalId],
    ),
    db.query("SELECT key, value FROM portal_settings WHERE key = ANY($1)", [setupKeys]),
    db.query(
      "SELECT id, name, facility, locum_eligible, locum_questions FROM wards ORDER BY facility, name",
    ),
    db.query(
      `SELECT f.legacy_facility AS facility, f.timezone, v.configuration
       FROM scheduling_facilities f
       JOIN LATERAL (SELECT configuration FROM scheduling_config_versions
                     WHERE facility_id = f.id ORDER BY version DESC LIMIT 1) v ON true
       ORDER BY f.legacy_facility`,
    ),
    db.query(
      `SELECT role, type, days::float AS days FROM leave_entitlement_overrides
       WHERE scope = 'role' ORDER BY role, type`,
    ),
  ]);
  const wardName = new Map(wards.rows.map((w) => [w.id, w]));
  const scheduling = facilities.rows.map((f) => {
    const missing = new Set();
    const configuration = mapWards(
      f.configuration,
      (id) => {
        const ward = wardName.get(id);
        return ward && ward.facility === f.facility ? ward.name : undefined;
      },
      "wardName",
      "wardId",
      missing,
    );
    // Rules for a ward deleted since they were saved cannot be carried over.
    configuration.wardPolicies = configuration.wardPolicies.filter((p) => p.wardName);
    configuration.requirements = configuration.requirements.filter((r) => r.wardName);
    return { facility: f.facility, timezone: f.timezone, configuration };
  });
  return {
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    hospital: { name: hospital.name, logo: hospital.logo },
    roles: roles.rows.map((r) => ({
      key: r.key,
      label: r.label,
      description: r.description ?? "",
      custom: !r.is_system,
    })),
    settings: Object.fromEntries(settings.rows.map((s) => [s.key, parse(s.value)])),
    wards: wards.rows.map((w) => ({
      name: w.name,
      facility: w.facility,
      locum_eligible: !!w.locum_eligible,
      locum_questions: w.locum_questions ?? null,
    })),
    scheduling,
    roleEntitlements: entitlements.rows,
  };
}

// Check the parts of an export file the import writes directly (the wizard
// settings are checked by the setup validator when the hospital is saved).
function checkFile(file) {
  const errors = [];
  const add = (path, message) => errors.push({ path, message });
  if (!obj(file) || file.format !== FORMAT)
    throw new TransferError(400, "This is not a hospital setup file");
  if (file.version !== VERSION)
    throw new TransferError(400, `Setup file version ${file.version} is not supported`);
  const wards = Array.isArray(file.wards) ? file.wards : [];
  if (wards.length > 1000) add("wards", "Up to 1000 wards");
  const seen = new Set();
  wards.forEach((w, i) => {
    const p = `wards[${i}]`;
    if (!obj(w)) return add(p, "Invalid ward");
    if (typeof w.name !== "string" || !w.name.trim() || w.name.trim().length > 160)
      add(`${p}.name`, "Ward name required (up to 160 characters)");
    if (w.facility !== null && (typeof w.facility !== "string" || !w.facility.trim()))
      add(`${p}.facility`, "Site required");
    try {
      cleanQuestions(w.locum_questions);
    } catch (error) {
      add(`${p}.locum_questions`, error.message);
    }
    // Staffing minimums in older files are ignored: staffing lives in the
    // scheduling rules (requirements), which the file also carries.
    const key = `${w.facility ?? ""}|${String(w.name).trim().toLowerCase()}`;
    if (seen.has(key)) add(`${p}.name`, "Duplicate ward at this site");
    seen.add(key);
  });
  const scheduling = Array.isArray(file.scheduling) ? file.scheduling : [];
  scheduling.forEach((s, i) => {
    if (!obj(s) || typeof s.facility !== "string" || !obj(s.configuration))
      add(`scheduling[${i}]`, "Invalid scheduling rules");
  });
  const entitlements = Array.isArray(file.roleEntitlements) ? file.roleEntitlements : [];
  entitlements.forEach((e, i) => {
    if (
      !obj(e) ||
      typeof e.role !== "string" ||
      typeof e.type !== "string" ||
      typeof e.days !== "number" ||
      !(e.days >= 0 && e.days <= 366)
    )
      add(`roleEntitlements[${i}]`, "Invalid role entitlement");
  });
  if (errors.length) throw new TransferError(400, "The setup file has invalid entries", errors);
  return { wards, scheduling, entitlements };
}

// The previous import's file, per hospital, so a repeated import changes only
// what changed in the file since then (lib/three-way-merge.js).
const BASE_KEY = "setup_import_base";
const hash = (value) =>
  value ? crypto.createHash("sha256").update(String(value)).digest("hex") : null;
// Identities of list items, so lists merge item by item.
const ITEM_KEYS = {
  capabilities: "key",
  shifts: "code",
  patterns: "id",
  roles: "id",
  coverageRules: "id",
  wardPolicies: "wardName",
};
function keyOf(path, item) {
  if (!obj(item)) return null;
  const list = path[path.length - 1];
  if (list === "requirements")
    return [item.wardName, item.shift, item.category, item.weekday].join("|");
  const field = ITEM_KEYS[list];
  return field && item[field] != null ? String(item[field]) : null;
}
const wardKey = (w) => `${w.facility ?? ""}|${String(w.name).trim().toLowerCase()}`;
const wardShape = (w) => ({
  name: String(w.name).trim(),
  facility: w.facility,
  locum_eligible: !!w.locum_eligible,
  // Left out when not set, so files without questions never remove a ward's own.
  ...(w.locum_questions ? { locum_questions: cleanQuestions(w.locum_questions) } : {}),
});

async function readBase(db) {
  const { rows } = await db.query("SELECT value FROM portal_settings WHERE key = $1", [BASE_KEY]);
  const value = parse(rows[0]?.value);
  return obj(value) ? value : {};
}
async function saveBase(db, base) {
  await db.query(
    `INSERT INTO portal_settings (key, value) VALUES ($1, $2)
     ON CONFLICT (hospital_id, key) DO UPDATE SET value = EXCLUDED.value`,
    [BASE_KEY, JSON.stringify(base)],
  );
}

// Readable names for conflicts shown to the person importing.
const SETTING_LABELS = {
  gps_settings: "Sites & GPS",
  min_password_length: "Minimum password length",
  password_expiry_days: "Password expiry (days)",
  idle_timeout_minutes: "Idle sign-out (minutes)",
  sick_emergency_max_days: "Sick/Emergency maximum (days)",
  shift_switch_min_notice_hours: "Shift-switch notice (hours)",
  grace_leave_types: "Grace leave types",
  leave_entitlement_defaults: "Default leave entitlements",
  rota_deadlines: "Rota deadlines",
  rota_jobs_paused: "Automatic rota jobs paused",
  shift_reminder_settings: "Reminders",
  capabilities: "Permissions",
  menu_permissions: "Menu access",
  gender_balance: "Gender mix on the rota",
  shift_end_settings: "How shifts end (clock-out)",
};
const human = (v) =>
  String(v)
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();
function describe(path, { wards = new Map(), sites = new Map() } = {}) {
  const [section, ...rest] = path;
  const tail = (parts) => (parts.length ? ` › ${parts.map(human).join(" › ")}` : "");
  if (section === "settings")
    return `${SETTING_LABELS[rest[0]] ?? human(rest[0])}${tail(rest.slice(1))}`;
  if (section === "logo") return "Logo";
  if (section === "wards") {
    const w = wards.get(rest[0]);
    return `Ward ${w?.name ?? rest[0]}${w?.facility ? ` (${w.facility})` : ""}${rest[1] ? `: ${human(rest[1])}` : ""}`;
  }
  if (section === "entitlements") {
    const [role, type] = String(rest[0]).split("|");
    return `${type} leave entitlement for ${human(role)}`;
  }
  if (section === "scheduling") {
    const [site, list, id, ...more] = rest;
    const item =
      id === undefined
        ? ""
        : ` ${list === "requirements" ? String(id).split("|").join(" · ") : id}`;
    return `Scheduling rules at ${sites.get(site) ?? site}${list ? ` › ${human(list)}${item}` : ""}${tail(more)}`;
  }
  return path.map(human).join(" › ");
}
const conflictOut = (labels) => (c) => ({
  key: conflictKey(c.path),
  label: describe(c.path, labels),
  test: c.test === undefined ? null : c.test,
  live: c.live,
});
const decider = (resolutions) => (path) => resolutions?.[conflictKey(path)];

// Roles are added, never removed: a role the file has that this hospital does
// not is added, unless it was in the previous import too (it was removed here).
function rolesToAdd(fileRoles, liveKeys, base) {
  const before = new Set((Array.isArray(base.roles) ? base.roles : []).map((r) => r.key));
  return fileRoles.filter((r) => !liveKeys.has(r.key) && !before.has(r.key)).map((r) => r.key);
}

// The setup wizard's values for a repeated import into an existing hospital:
// its current settings with only the file's changes since the previous import
// applied, and the conflicts (changed on both sides) with `resolutions` applied
// ({ [conflict key]: "live" | "test" }; unanswered ones show the file's value).
async function mergeSetupPreview(db, hospitalId, file, setupKeys, resolutions = {}) {
  if (!obj(file) || file.format !== FORMAT || !obj(file.settings))
    throw new TransferError(400, "This is not a hospital setup file");
  const [{ rows: hospitals }, { rows: roles }, { rows: settings }, base] = await Promise.all([
    db.query("SELECT name, logo FROM hospitals WHERE id = $1", [hospitalId]),
    db.query("SELECT role_key FROM hospital_roles WHERE hospital_id = $1 AND role_key <> 'admin'", [
      hospitalId,
    ]),
    db.query("SELECT key, value FROM portal_settings WHERE key = ANY($1)", [setupKeys]),
    readBase(db),
  ]);
  if (!hospitals[0]) throw new TransferError(404, "Hospital not found");
  const ctx = { conflicts: [], resolve: decider(resolutions) };
  const live = Object.fromEntries(settings.map((r) => [r.key, parse(r.value)]));
  const baseSettings = obj(base.settings) ? base.settings : {};
  const merged = {};
  const changed = [];
  for (const key of setupKeys) {
    const value = merge(
      baseSettings[key],
      file.settings[key],
      live[key],
      keyOf,
      ["settings", key],
      ctx,
    );
    if (value !== undefined) merged[key] = value;
    if (!equal(value, live[key])) changed.push(key);
  }
  const liveLogo = hospitals[0].logo ?? null;
  const fileLogo = file.hospital?.logo ?? null;
  const known = "logoHash" in base;
  let logo = fileLogo;
  if (known && hash(fileLogo) === base.logoHash)
    logo = liveLogo; // unchanged in the file
  else if (known && hash(liveLogo) !== base.logoHash && hash(liveLogo) !== hash(fileLogo)) {
    // Replaced on both sides: the images themselves are not shown in the list.
    ctx.conflicts.push({
      path: ["logo"],
      test: fileLogo ? "The test hospital's logo" : "No logo",
      live: liveLogo ? "The logo uploaded here" : "No logo",
    });
    if (ctx.resolve(["logo"]) === "live") logo = liveLogo;
  }
  if (logo !== liveLogo) changed.push("logo");
  const fileRoles = Array.isArray(file.roles) ? file.roles : [];
  const liveKeys = new Set(roles.map((r) => r.role_key));
  const added = rolesToAdd(fileRoles, liveKeys, base);
  return {
    name: hospitals[0].name,
    logo,
    roles: { enabled: [...liveKeys, ...added] },
    settings: merged,
    changed,
    rolesAdded: added,
    previousImport: base.importedAt ?? null,
    conflicts: ctx.conflicts.map(conflictOut()),
  };
}

// Write wards, role entitlements and scheduling rules into the hospital whose
// context this runs in. Repeatable: compared with the previous import, only what
// the file changed is written; everything else (including edits made in this
// environment) is kept. Wards and entitlements are never removed.
//
// Items changed both here and in the file since the previous import are
// conflicts: with dryRun nothing is written and the conflicts are returned;
// otherwise every conflict needs a decision in `resolutions`
// ({ [conflict key]: "live" | "test" }) or nothing is written (409).
// Each site's rules are saved separately, so one invalid site does not stop the
// others; the result reports each.
async function importSetup({ resolutions = {}, dryRun = false, ...options }) {
  const plan = await runImport({ ...options, resolutions, write: false });
  if (dryRun) return { conflicts: plan.conflicts };
  const open = plan.conflicts.filter((c) => !["live", "test"].includes(resolutions[c.key]));
  if (open.length)
    throw new TransferError(
      409,
      "Choose whether to keep the live value or use the test value for each conflict",
      undefined,
      open,
    );
  return runImport({ ...options, resolutions, write: true });
}

const questionsJson = (w) => (w.locum_questions ? JSON.stringify(w.locum_questions) : null);
async function runImport({ pool, service, userId, file, resolutions, write }) {
  const { wards, scheduling, entitlements } = checkFile(file);
  const base = await readBase(pool);
  const ctx = { conflicts: [], resolve: decider(resolutions) };
  const labels = {
    wards: new Map(wards.map((w) => [wardKey(w), { name: w.name.trim(), facility: w.facility }])),
    sites: new Map(scheduling.map((s) => [s.facility.toLowerCase(), s.facility])),
  };
  const { rows: roleRows } = await pool.query("SELECT role_key FROM hospital_roles");
  const enabledRoles = new Set(roleRows.map((r) => r.role_key));
  const counts = {
    wardsAdded: 0,
    wardsUpdated: 0,
    wardsUnchanged: 0,
    entitlementsSaved: 0,
    entitlementsUnchanged: 0,
  };
  const client = write ? await pool.connect() : pool;
  try {
    if (write) await client.query("BEGIN");
    const baseWards = new Map((base.wards ?? []).map((w) => [wardKey(w), wardShape(w)]));
    const { rows: liveRows } = await client.query(
      `SELECT DISTINCT ON (facility, lower(name)) id, name, facility, locum_eligible, locum_questions
       FROM wards ORDER BY facility, lower(name), created_at`,
    );
    const liveWards = new Map(liveRows.map((w) => [wardKey(w), w]));
    for (const w of wards) {
      const key = wardKey(w);
      const live = liveWards.get(key);
      const value = merge(
        baseWards.get(key),
        wardShape(w),
        live && wardShape(live),
        keyOf,
        ["wards", key],
        ctx,
      );
      if (!value) continue; // removed here and unchanged in the file: stays removed
      if (live && equal(value, wardShape(live))) {
        counts.wardsUnchanged++;
        continue;
      }
      if (live) counts.wardsUpdated++;
      else counts.wardsAdded++;
      if (!write) continue;
      if (live)
        await client.query(
          "UPDATE wards SET locum_eligible = $2, locum_questions = $3 WHERE id = $1",
          [live.id, value.locum_eligible, questionsJson(value)],
        );
      else
        await client.query(
          "INSERT INTO wards (name, facility, locum_eligible, locum_questions) VALUES ($1, $2, $3, $4)",
          [value.name, value.facility, value.locum_eligible, questionsJson(value)],
        );
    }
    const entKey = (e) => `${e.role}|${e.type}`;
    const baseEnt = new Map((base.roleEntitlements ?? []).map((e) => [entKey(e), e.days]));
    const { rows: liveEntRows } = await client.query(
      "SELECT role, type, days::float AS days FROM leave_entitlement_overrides WHERE scope = 'role'",
    );
    const liveEnt = new Map(liveEntRows.map((e) => [entKey(e), e.days]));
    for (const e of entitlements) {
      // Entitlements for roles this hospital does not use would never apply.
      if (!enabledRoles.has(e.role)) continue;
      const key = entKey(e);
      const days = merge(
        baseEnt.get(key),
        e.days,
        liveEnt.get(key),
        keyOf,
        ["entitlements", key],
        ctx,
      );
      if (days === undefined) continue;
      if (days === liveEnt.get(key)) {
        counts.entitlementsUnchanged++;
        continue;
      }
      counts.entitlementsSaved++;
      if (!write) continue;
      await client.query(
        `INSERT INTO leave_entitlement_overrides (scope, role, type, days, created_by)
         VALUES ('role', $1, $2, $3, $4)
         ON CONFLICT (hospital_id, role, type) WHERE scope = 'role'
         DO UPDATE SET days = EXCLUDED.days, updated_at = NOW()`,
        [e.role, e.type, days, userId],
      );
    }
    if (write) {
      await client.query("INSERT INTO audit_logs (action, actor_id, target) VALUES ($1, $2, $3)", [
        "Hospital setup imported",
        userId,
        `${counts.wardsAdded} wards added, ${counts.wardsUpdated} updated; ${counts.entitlementsSaved} role entitlements; from ${file.hospital?.name ?? "a setup file"}`,
      ]);
      await client.query("COMMIT");
    }
  } catch (error) {
    if (write) await client.query("ROLLBACK");
    throw error;
  } finally {
    if (write) client.release();
  }

  // Sites come from the setup's GPS settings and the wards just added; listing
  // creates their scheduling records and grants this administrator access.
  const sites = [];
  const baseScheduling = obj(base.scheduling) ? { ...base.scheduling } : {};
  if (scheduling.length) {
    const accessible = write
      ? new Set(
          (await service.listFacilities(userId, { administrator: true })).facilities.map(
            (f) => f.id,
          ),
        )
      : null;
    const { rows } = await pool.query("SELECT id, legacy_facility FROM scheduling_facilities");
    const byName = new Map(rows.map((f) => [f.legacy_facility.toLowerCase(), f.id]));
    for (const s of scheduling) {
      const site = s.facility.toLowerCase();
      const facilityId = byName.get(site);
      if (!facilityId || (accessible && !accessible.has(facilityId))) {
        sites.push({
          facility: s.facility,
          saved: false,
          error: `No site named ${s.facility}. Add it in Sites & GPS, then import again.`,
        });
        continue;
      }
      try {
        const { rows: siteWards } = await pool.query(
          "SELECT id, name FROM wards WHERE facility = (SELECT legacy_facility FROM scheduling_facilities WHERE id = $1)",
          [facilityId],
        );
        const wardId = new Map(siteWards.map((w) => [w.name.toLowerCase(), w.id]));
        const wardName = new Map(siteWards.map((w) => [w.id, w.name]));
        const { rows: versions } = await pool.query(
          `SELECT id, revision, status, configuration FROM scheduling_config_versions
           WHERE facility_id = $1 ORDER BY version DESC LIMIT 1`,
          [facilityId],
        );
        const latest = versions[0];
        // This site's current rules, by ward name, to merge with the file.
        const current =
          latest &&
          mapWards(latest.configuration, (id) => wardName.get(id), "wardName", "wardId", new Set());
        const merged = merge(
          baseScheduling[site],
          s.configuration,
          current,
          keyOf,
          ["scheduling", site],
          ctx,
        );
        if (current && equal(merged, current)) {
          sites.push({ facility: s.facility, saved: true, unchanged: true });
          baseScheduling[site] = s.configuration;
          continue;
        }
        if (!write) {
          sites.push({ facility: s.facility, saved: true });
          continue;
        }
        const missing = new Set();
        const configuration = mapWards(
          merged,
          (name) => (typeof name === "string" ? wardId.get(name.toLowerCase()) : undefined),
          "wardId",
          "wardName",
          missing,
        );
        if (missing.size)
          throw new TransferError(422, `Wards not found at this site: ${[...missing].join(", ")}`);
        if (!latest)
          await service.create(
            userId,
            facilityId,
            { configuration },
            { single: true, apply: true },
          );
        else if (latest.status === "draft")
          await service.update(
            userId,
            facilityId,
            latest.id,
            { revision: latest.revision, configuration },
            { apply: true },
          );
        else
          throw new TransferError(
            409,
            "This site's saved rules cannot be replaced here; edit them on the Scheduling page",
          );
        sites.push({ facility: s.facility, saved: true });
        baseScheduling[site] = s.configuration;
      } catch (error) {
        if (!(error instanceof TransferError) && !Number.isInteger(error.status)) throw error;
        // This site keeps its previous base, so the next import tries again.
        sites.push({
          facility: s.facility,
          saved: false,
          error: error.message,
          ...(error.errors || error.details ? { errors: error.errors ?? error.details } : {}),
        });
      }
    }
  }
  const conflicts = ctx.conflicts.map(conflictOut(labels));
  if (!write) return { ...counts, sites, conflicts };
  // Remember this file as the base for the next import. The wizard settings
  // were saved (with the same merge) just before this call. A conflict decided
  // in favour of the live value is not asked again: the file's value becomes
  // the base, so only a later change in the file raises it again.
  await saveBase(pool, {
    importedAt: new Date().toISOString(),
    source: file.hospital?.name ?? null,
    logoHash: hash(file.hospital?.logo ?? null),
    roles: file.roles ?? [],
    settings: obj(file.settings) ? file.settings : {},
    wards: wards.map(wardShape),
    roleEntitlements: entitlements,
    scheduling: baseScheduling,
  });
  return { ...counts, sites, conflicts };
}

module.exports = {
  exportSetup,
  importSetup,
  mergeSetupPreview,
  checkFile,
  TransferError,
  FORMAT,
  VERSION,
};
