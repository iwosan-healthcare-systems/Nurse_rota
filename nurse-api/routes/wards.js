const router = require("express").Router();
const pool = require("../db");
const { requireCapability } = require("../middleware/capability");
const { removeWardFromRules, staffingSummary, syncWardMinimums } = require("../lib/ward-staffing");
const { cleanQuestions } = require("../lib/locum-questions");
const { usesLagoonDefaults } = require("../lib/hospital-defaults");
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

router.get(
  "/",
  wrap(async (req, res) => {
    const conditions = [];
    const params = [];

    if (req.query.facility) {
      conditions.push(`facility = $${params.length + 1}`);
      params.push(req.query.facility);
    }
    if (req.query.facility_or_null) {
      conditions.push(`(facility = $${params.length + 1} OR facility IS NULL)`);
      params.push(req.query.facility_or_null);
    }

    const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
    const { rows } = await pool.query(`SELECT * FROM wards ${where} ORDER BY name`, params);
    // Each ward's requirements from its site's saved scheduling rules, to view
    // on the Wards page (null: the site has no saved rules yet).
    const { rows: rules } = await pool.query(
      `SELECT f.legacy_facility AS facility, v.configuration FROM scheduling_facilities f
       JOIN LATERAL (SELECT configuration FROM scheduling_config_versions
                     WHERE facility_id = f.id ORDER BY version DESC LIMIT 1) v ON true`,
    );
    const bySite = new Map(rules.map((r) => [r.facility, r.configuration]));
    res.json(
      rows.map((w) => ({
        ...w,
        staffing: bySite.has(w.facility) ? staffingSummary(bySite.get(w.facility), w.id) : null,
        // Wards without their own locum questions ask Lagoon's original ones at
        // Lagoon, and none elsewhere.
        original_locum_questions: !w.locum_questions && usesLagoonDefaults(w.hospital_id),
        original_questions_available: usesLagoonDefaults(w.hospital_id),
      })),
    );
  }),
);

// A ward is a name at a site. Its minimum staffing is set per shift and weekday
// in the site's scheduling rules (Scheduling page → Ward requirements), which the
// rota engine uses; the wards table's minimum columns are a copy refreshed from
// those rules (lib/ward-staffing.js) and are not edited here.
router.post(
  "/",
  requireCapability("manage_wards", ["admin", "cno"]),
  wrap(async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) return res.status(400).json({ error: "Name is required" });
    const facility =
      typeof req.body?.facility === "string" && req.body.facility.trim()
        ? req.body.facility.trim()
        : null;
    const { rows } = await pool.query(
      "INSERT INTO wards (name, facility) VALUES ($1, $2) RETURNING *",
      [name, facility],
    );
    res.status(201).json(rows[0]);
  }),
);

router.patch(
  "/:id",
  requireCapability("manage_wards", ["admin", "cno"]),
  wrap(async (req, res) => {
    const allowed = ["name", "facility", "locum_eligible", "locum_questions"];
    const fields = Object.keys(req.body ?? {}).filter((k) => allowed.includes(k));
    if (!fields.length) return res.status(400).json({ error: "No valid fields to update" });
    if (fields.includes("name") && !(typeof req.body.name === "string" && req.body.name.trim()))
      return res.status(400).json({ error: "Name is required" });
    let questions = null;
    try {
      questions = cleanQuestions(req.body.locum_questions);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const {
        rows: [current],
      } = await client.query("SELECT id, facility FROM wards WHERE id = $1 FOR UPDATE", [
        req.params.id,
      ]);
      if (!current) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Ward not found" });
      }
      const values = fields.map((f) =>
        f === "name"
          ? req.body.name.trim()
          : f === "facility"
            ? req.body.facility || null
            : f === "locum_questions"
              ? questions && JSON.stringify(questions)
              : req.body[f],
      );
      const moving =
        fields.includes("facility") &&
        (values[fields.indexOf("facility")] ?? null) !== current.facility;
      // Moving to another site: the old site's rules drop this ward.
      if (moving) await removeWardFromRules(client, current.facility, current.id, req.user?.userId);
      const sets = fields.map((f, i) => `${f} = $${i + 1}`);
      const { rows } = await client.query(
        `UPDATE wards SET ${sets.join(", ")} WHERE id = $${values.length + 1} RETURNING *`,
        [...values, req.params.id],
      );
      if (moving && rows[0].facility) {
        // Its copied minimums now come from the new site's rules (none yet).
        const { rows: rules } = await client.query(
          `SELECT v.configuration FROM scheduling_config_versions v
           JOIN scheduling_facilities f ON f.id = v.facility_id
           WHERE f.legacy_facility = $1 ORDER BY v.version DESC LIMIT 1`,
          [rows[0].facility],
        );
        if (rules[0]) await syncWardMinimums(client, rows[0].facility, rules[0].configuration);
      }
      await client.query("COMMIT");
      const { rows: fresh } = await pool.query("SELECT * FROM wards WHERE id = $1", [current.id]);
      res.json(fresh[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      if (error.status) return res.status(error.status).json({ error: error.message });
      throw error;
    } finally {
      client.release();
    }
  }),
);

router.delete(
  "/:id",
  requireCapability("manage_wards", ["admin", "cno"]),
  wrap(async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const {
        rows: [ward],
      } = await client.query("SELECT id, facility FROM wards WHERE id = $1 FOR UPDATE", [
        req.params.id,
      ]);
      if (ward) {
        // Its site's rules drop the ward, so they stay valid for saving.
        await removeWardFromRules(client, ward.facility, ward.id, req.user?.userId);
        await client.query("DELETE FROM wards WHERE id = $1", [ward.id]);
      }
      await client.query("COMMIT");
      res.json({ success: true });
    } catch (error) {
      await client.query("ROLLBACK");
      if (error.status) return res.status(error.status).json({ error: error.message });
      throw error;
    } finally {
      client.release();
    }
  }),
);

module.exports = router;
