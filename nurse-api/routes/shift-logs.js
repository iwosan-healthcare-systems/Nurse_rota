const router = require("express").Router();
const pool = require("../db");
const { requireCapability } = require("../middleware/capability");
const { periodStartForShiftDate } = require("../lib/period-start");
const {
  AttendanceError,
  configuredAttendanceDefinition,
  configuredStart,
  updateConfiguredAttendance,
} = require("../lib/configured-attendance");
const { clockOutReview, getShiftEndSettings } = require("../lib/shift-end-settings");
const { notifyOvertimePending } = require("../lib/overtime-notifications");
const wrap = (fn) => (req, res, next) =>
  fn(req, res, next).catch((error) =>
    error instanceof AttendanceError
      ? res.status(error.status).json({ error: error.message })
      : next(error),
  );

// Must be before GET / to avoid conflict
router.get(
  "/current",
  wrap(async (req, res) => {
    const { nurse_id, shift_date } = req.query;
    if (!nurse_id || !shift_date)
      return res.status(400).json({ error: "nurse_id and shift_date required" });
    const { rows } = await pool.query(
      `SELECT * FROM shift_logs
     WHERE nurse_id = $1 AND is_leave = false
     AND (ended_at IS NULL OR shift_date = $2)
     ORDER BY started_at DESC LIMIT 1`,
      [nurse_id, shift_date],
    );
    res.json(rows[0] ?? null);
  }),
);

router.get(
  "/",
  wrap(async (req, res) => {
    const conditions = [];
    const params = [];

    if (req.query.nurse_id) {
      conditions.push(`nurse_id = $${params.length + 1}`);
      params.push(req.query.nurse_id);
    }
    if (req.query.shift_date) {
      conditions.push(`shift_date = $${params.length + 1}`);
      params.push(req.query.shift_date);
    }
    if (req.query.shift_date_in) {
      const dates = req.query.shift_date_in.split(",");
      conditions.push(`shift_date = ANY($${params.length + 1}::date[])`);
      params.push(dates);
    }
    if (req.query.from) {
      conditions.push(`shift_date >= $${params.length + 1}`);
      params.push(req.query.from);
    }
    if (req.query.to) {
      conditions.push(`shift_date <= $${params.length + 1}`);
      params.push(req.query.to);
    }
    if (req.query.period_start) {
      conditions.push(`period_start = $${params.length + 1}`);
      params.push(req.query.period_start);
    }
    if (req.query.ended_at_null === "true") {
      conditions.push("ended_at IS NULL");
    }
    if (req.query.ended_at_not_null === "true") {
      conditions.push("ended_at IS NOT NULL");
    }
    if (req.query.is_locum === "true") {
      conditions.push("is_locum = true");
    } else if (req.query.is_locum === "false") {
      conditions.push("is_locum = false");
    }
    if (req.query.hours_not_null === "true") {
      conditions.push("hours_logged IS NOT NULL");
    }
    if (req.query.is_missed === "true") {
      conditions.push("is_missed = true");
    } else if (req.query.is_missed === "false") {
      conditions.push("is_missed = false");
    }

    const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
    let query = `SELECT * FROM shift_logs ${where} ORDER BY started_at DESC`;
    if (req.query.limit) {
      query += ` LIMIT $${params.length + 1}`;
      params.push(parseInt(req.query.limit, 10));
    }
    const { rows } = await pool.query(query, params);
    res.json(rows);
  }),
);

router.post(
  "/",
  wrap(async (req, res) => {
    const {
      nurse_id,
      shift_date,
      shift_type,
      started_at,
      expected_end_at,
      period_start,
      is_late,
      late_minutes,
      late_reason,
      latitude,
      longitude,
      ip_address,
      is_locum,
      locum_request_id,
      is_swap,
      swap_note,
      is_leave,
      leave_request_id,
      is_missed,
      ended_at,
      hours_logged,
    } = req.body;

    if (!shift_date || !shift_type || !started_at || !expected_end_at)
      return res.status(400).json({ error: "Missing required fields" });

    // Admins/CNO can log shifts for any nurse; other users can only log their own
    const userRoles = req.user?.roles || [];
    const isAdmin = userRoles.some((r) => ["admin", "cno"].includes(r));
    let resolvedNurseId = nurse_id;
    if (!isAdmin) {
      let { rows: nurseRows } = await pool.query(
        "SELECT id FROM nurses WHERE profile_id = $1 LIMIT 1",
        [req.user.userId],
      );
      if (!nurseRows[0]) {
        const { rows: byName } = await pool.query(
          "SELECT id FROM nurses WHERE LOWER(name) = LOWER((SELECT full_name FROM profiles WHERE id = $1)) LIMIT 1",
          [req.user.userId],
        );
        if (byName[0]) {
          nurseRows = byName;
          pool
            .query("UPDATE nurses SET profile_id = $1 WHERE id = $2", [
              req.user.userId,
              byName[0].id,
            ])
            .catch(() => {});
        }
      }
      if (!nurseRows[0])
        return res.status(403).json({ error: "Nurse record not found for this account" });
      resolvedNurseId = nurseRows[0].id;
    }
    if (!resolvedNurseId) return res.status(400).json({ error: "nurse_id required" });

    const resolvedPeriodStart = await periodStartForShiftDate(shift_date, period_start);
    // Locum claims flip the claimant's own cell, so a configured locum duty
    // resolves its saved timing from that cell like any other configured duty.
    const definition =
      !is_swap && !is_leave
        ? await configuredAttendanceDefinition(pool, resolvedNurseId, shift_date, shift_type)
        : null;
    let attendance = definition
      ? configuredStart(definition, req.body, { admin: isAdmin })
      : null;

    // If a locum accepted after the scheduled start, credit from that scheduled
    // start. Locums accepted beforehand retain the normal attendance calculation.
    if (is_locum && locum_request_id) {
      const { rows: [claim] } = await pool.query(
        `SELECT lr.shift_starts_at, li.responded_at
         FROM locum_requests lr
         JOIN locum_invites li ON li.locum_request_id = lr.id
         WHERE lr.id = $1 AND li.nurse_id = $2 AND li.status = 'accepted'`,
        [locum_request_id, resolvedNurseId],
      );
      const scheduledStart = Date.parse(claim?.shift_starts_at);
      const acceptedAt = Date.parse(claim?.responded_at);
      if (claim && Number.isFinite(scheduledStart) && Number.isFinite(acceptedAt) && acceptedAt > scheduledStart) {
        if (attendance) {
          attendance = { ...attendance, started_at: new Date(scheduledStart).toISOString(), is_late: false, late_minutes: 0 };
        } else {
          started_at = new Date(scheduledStart).toISOString();
          is_late = false;
          late_minutes = 0;
        }
      }
    }

    let rows;
    try {
      ({ rows } = await pool.query(
        `INSERT INTO shift_logs
       (nurse_id, shift_date, shift_type, started_at, expected_end_at, period_start,
        is_late, late_minutes, late_reason, latitude, longitude, ip_address,
        is_locum, locum_request_id, is_swap, swap_note, is_leave, leave_request_id,
        is_missed, ended_at, hours_logged, scheduling_definition)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb)
       RETURNING *`,
        [
          resolvedNurseId,
          shift_date,
          shift_type,
          attendance ? attendance.started_at : started_at,
          attendance ? attendance.expected_end_at : expected_end_at,
          resolvedPeriodStart,
          attendance ? attendance.is_late : is_late || false,
          attendance ? attendance.late_minutes : late_minutes || null,
          late_reason || null,
          latitude || null,
          longitude || null,
          ip_address || null,
          is_locum || false,
          locum_request_id || null,
          is_swap || false,
          swap_note || null,
          is_leave || false,
          leave_request_id || null,
          is_missed || false,
          attendance ? attendance.ended_at : (ended_at ?? null),
          attendance ? attendance.hours_logged : hours_logged != null ? hours_logged : null,
          definition ? JSON.stringify(definition) : null,
        ],
      ));
    } catch (err) {
      // Duplicate double-tap / network retry of the same start-shift request —
      // the DB unique index (022_prevent_duplicate_shift_logs) rejected the insert.
      // Treat it as a no-op and hand back the row that already exists instead of a 500.
      if (err.code === "23505" && err.constraint === "uq_shift_logs_live_start") {
        const { rows: existing } = await pool.query(
          `SELECT * FROM shift_logs
           WHERE nurse_id = $1 AND shift_date = $2 AND shift_type = $3
             AND is_leave = false AND is_missed = false
           LIMIT 1`,
          [resolvedNurseId, shift_date, shift_type],
        );
        if (existing[0]) return res.status(200).json(existing[0]);
      }
      throw err;
    }
    res.status(201).json(rows[0]);
  }),
);

// Bulk insert shift logs (used for leave approval)
router.post(
  "/bulk",
  requireCapability("manage_shift_logs", ["admin", "cno", "chief_matron", "hr_admin"]),
  wrap(async (req, res) => {
    const rows = Array.isArray(req.body) ? req.body : [req.body];
    if (!rows.length) return res.status(400).json({ error: "Array of shift logs required" });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const results = [];
      for (const row of rows) {
        const resolvedPeriodStart = await periodStartForShiftDate(row.shift_date, row.period_start);
        const { rows: inserted } = await client.query(
          `INSERT INTO shift_logs
         (nurse_id, shift_date, shift_type, started_at, expected_end_at, period_start,
          is_leave, leave_request_id, hours_logged, ended_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT DO NOTHING
         RETURNING *`,
          [
            row.nurse_id,
            row.shift_date,
            row.shift_type || "LEAVE",
            row.started_at,
            row.expected_end_at,
            resolvedPeriodStart,
            row.is_leave || true,
            row.leave_request_id || null,
            row.hours_logged || null,
            row.ended_at || null,
          ],
        );
        if (inserted[0]) results.push(inserted[0]);
      }
      await client.query("COMMIT");
      res.status(201).json(results);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }),
);

// Late clock-outs, overtime and shifts nobody clocked out of, for Reports.
router.get(
  "/clock-outs",
  requireCapability("view_reports", [
    "admin",
    "cno",
    "chief_matron",
    "head_nurse",
    "hr_admin",
    "service_support",
  ]),
  wrap(async (req, res) => {
    const conditions = [
      `(sl.overtime_status IS NOT NULL OR sl.late_clock_out_reason IS NOT NULL
        OR sl.end_method = 'not_clocked_out')`,
    ];
    const params = [];
    const DATE = /^\d{4}-\d{2}-\d{2}$/;
    if (DATE.test(req.query.from ?? "")) {
      params.push(req.query.from);
      conditions.push(`sl.shift_date >= $${params.length}`);
    }
    if (DATE.test(req.query.to ?? "")) {
      params.push(req.query.to);
      conditions.push(`sl.shift_date <= $${params.length}`);
    }
    const { rows } = await pool.query(
      `SELECT sl.id, sl.nurse_id, sl.shift_date::text AS shift_date, sl.shift_type,
              sl.scheduling_definition->>'name' AS shift_name,
              sl.started_at, sl.expected_end_at, sl.ended_at, sl.actual_ended_at,
              sl.hours_logged, sl.end_method, sl.late_clock_out_reason,
              sl.overtime_minutes, sl.overtime_status, sl.overtime_approved_minutes,
              sl.overtime_reviewed_at, sl.overtime_review_note,
              rp.full_name AS overtime_reviewed_by_name,
              n.name AS nurse_name, n.facility, n.ward, n.role
       FROM shift_logs sl
       JOIN nurses n ON n.id = sl.nurse_id
       LEFT JOIN profiles rp ON rp.id = sl.overtime_reviewed_by
       WHERE ${conditions.join(" AND ")}
       ORDER BY sl.shift_date DESC, sl.actual_ended_at DESC NULLS LAST`,
      params,
    );
    res.json(rows);
  }),
);

// Approve (all or part of) or reject a shift's overtime.
router.patch(
  "/:id/overtime",
  requireCapability("approve_overtime", ["admin", "cno", "chief_matron"]),
  wrap(async (req, res) => {
    const { decision, approved_minutes, note } = req.body ?? {};
    if (decision !== "approved" && decision !== "rejected")
      return res.status(400).json({ error: "Choose approve or reject" });
    const cleanNote = typeof note === "string" ? note.trim().slice(0, 500) : "";
    const {
      rows: [log],
    } = await pool.query("SELECT overtime_minutes FROM shift_logs WHERE id = $1", [req.params.id]);
    if (!log?.overtime_minutes)
      return res.status(404).json({ error: "No overtime recorded for this shift" });
    let minutes = null;
    if (decision === "approved") {
      minutes = approved_minutes == null ? log.overtime_minutes : Number(approved_minutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > log.overtime_minutes)
        return res.status(400).json({
          error: `Approved overtime must be 1 to ${log.overtime_minutes} minutes`,
        });
    } else if (!cleanNote) {
      return res.status(400).json({ error: "Give a reason for rejecting the overtime" });
    }
    const {
      rows: [saved],
    } = await pool.query(
      `UPDATE shift_logs
       SET overtime_status = $2, overtime_approved_minutes = $3, overtime_review_note = $4,
           overtime_reviewed_by = $5, overtime_reviewed_at = NOW()
       WHERE id = $1 RETURNING *`,
      [req.params.id, decision, minutes, cleanNote || null, req.user.userId],
    );
    res.json(saved);
  }),
);

const roundHours = (ms) => Math.round((ms / 3600000) * 100) / 100;

router.patch(
  "/:id",
  wrap(async (req, res) => {
    const allowed = ["ended_at", "hours_logged", "is_late", "late_minutes", "late_reason"];
    const fields = Object.keys(req.body).filter((k) => allowed.includes(k));
    if (!fields.length) return res.status(400).json({ error: "No valid fields to update" });

    const userRoles = req.user?.roles || [];
    const isAdmin = userRoles.some((r) => ["admin", "cno"].includes(r));

    // A clock-out: record the real time, and in manual mode check it against
    // the scheduled end (late reason, overtime). The credited hours still stop
    // at the scheduled end; time past it is overtime, reviewed separately.
    const {
      rows: [before],
    } = await pool.query(
      `SELECT sl.*, n.profile_id AS nurse_profile_id FROM shift_logs sl
       JOIN nurses n ON n.id = sl.nurse_id
       WHERE sl.id = $1 AND ($3::boolean OR sl.nurse_id = COALESCE(
         (SELECT id FROM nurses WHERE profile_id = $2 LIMIT 1),
         (SELECT id FROM nurses WHERE LOWER(name) = LOWER((SELECT full_name FROM profiles WHERE id = $2)) LIMIT 1)
       ))`,
      [req.params.id, req.user.userId, isAdmin],
    );
    if (!before) return res.status(404).json({ error: "Shift log not found or access denied" });
    const clockOut =
      req.body.ended_at != null && !before.ended_at && !before.is_missed && !before.is_leave
        ? await (async () => {
            const settings = await getShiftEndSettings(pool);
            const actualMs = isAdmin ? Date.parse(req.body.ended_at) : Date.now();
            if (!Number.isFinite(actualMs)) return { error: "Provide a valid shift end time" };
            const endMs = Date.parse(before.expected_end_at);
            const byManager = isAdmin && before.nurse_profile_id !== req.user.userId;
            if (settings.mode === "auto") {
              // Automatic mode: the shift ends at its scheduled end at the latest.
              return {
                actualMs: Math.min(actualMs, endMs),
                method: actualMs >= endMs ? "auto" : byManager ? "manager" : "nurse",
                review: { overtimeMinutes: 0, late: false },
                reason: null,
              };
            }
            const review = clockOutReview(before.expected_end_at, actualMs, settings);
            const reason =
              typeof req.body.late_clock_out_reason === "string"
                ? req.body.late_clock_out_reason.trim().slice(0, 500)
                : "";
            if (review.late && !reason && !byManager)
              return {
                error: "Give a reason for clocking out after the scheduled end",
                code: "late_clock_out_reason_required",
                overtime_minutes: review.overtimeMinutes,
              };
            return {
              actualMs,
              method: byManager ? "manager" : "nurse",
              review,
              reason: review.late ? reason || "Ended by a manager" : null,
            };
          })()
        : null;
    if (clockOut?.error) {
      const { error, ...extra } = clockOut;
      return res.status(400).json({ error, ...extra });
    }
    if (clockOut && !before.scheduling_definition) {
      const startMs = Date.parse(before.started_at);
      const creditedEnd = Math.max(
        startMs,
        Math.min(clockOut.actualMs, Date.parse(before.expected_end_at)),
      );
      req.body.ended_at = new Date(creditedEnd).toISOString();
      req.body.hours_logged = roundHours(creditedEnd - startMs);
      for (const field of ["ended_at", "hours_logged"])
        if (!fields.includes(field)) fields.push(field);
    }
    const recordClockOut = async (row) => {
      if (!clockOut) return row;
      const overtime = clockOut.review.overtimeMinutes || null;
      const {
        rows: [saved],
      } = await pool.query(
        `UPDATE shift_logs SET actual_ended_at = $2, end_method = $3, late_clock_out_reason = $4,
           overtime_minutes = $5, overtime_status = $6
         WHERE id = $1 RETURNING *`,
        [
          req.params.id,
          new Date(clockOut.actualMs).toISOString(),
          clockOut.method,
          clockOut.reason,
          overtime,
          overtime ? "pending" : null,
        ],
      );
      // A nurse's own late clock-out with a reason: email the reviewers. Not
      // awaited, so the clock-out responds at once and a mail failure never affects it.
      if (overtime && clockOut.method === "nurse")
        notifyOvertimePending(pool, req.params.id).catch((err) =>
          console.error("[shift-logs] overtime email failed:", err.message),
        );
      return { ...row, ...saved };
    };

    const sets = fields.map((f, i) => `${f} = $${i + 1}`);
    const configured = await updateConfiguredAttendance(
      pool,
      req.params.id,
      req.user.userId,
      isAdmin,
      req.body,
    );
    if (configured) return res.json(await recordClockOut(configured));
    const values = fields.map((f) => req.body[f]);
    values.push(req.params.id);

    let query;
    if (isAdmin) {
      query = `UPDATE shift_logs SET ${sets.join(", ")} WHERE id = $${values.length} RETURNING *`;
    } else {
      // Enforce ownership: only update if the shift log belongs to this user's nurse record.
      // Prefer profile_id (reliable); fall back to case-insensitive name match for
      // nurses that haven't been linked yet.
      values.push(req.user.userId);
      query = `UPDATE shift_logs SET ${sets.join(", ")}
      WHERE id = $${values.length - 1}
      AND nurse_id = COALESCE(
        (SELECT id FROM nurses WHERE profile_id = $${values.length}),
        (SELECT id FROM nurses WHERE LOWER(name) = LOWER((SELECT full_name FROM profiles WHERE id = $${values.length})) LIMIT 1)
      )
      RETURNING *`;
    }

    const { rows } = await pool.query(query, values);
    if (!rows[0]) return res.status(404).json({ error: "Shift log not found or access denied" });
    res.json(await recordClockOut(rows[0]));
  }),
);

module.exports = router;
