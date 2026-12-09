const cron = require("node-cron");
const pool = require("../db");
const { forEachHospital } = require("../lib/tenant-context");
const { sendMail, portalUrl } = require("../lib/mailer");
const { recordConfiguredMissedShifts } = require("../lib/configured-missed-shifts");
const { creditConfiguredLeave } = require("../lib/configured-leave-credit");
const { escapeReminderHtml } = require("../lib/configured-shift-reminders");
const { getShiftEndSettings } = require("../lib/shift-end-settings");

const SHIFT_TYPE_LABELS = { M: "Morning", N: "Night" };

function fmtShiftDate(shiftDate) {
  return new Date(shiftDate).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

// Both missed-shift INSERTs below only ever RETURNING nurse_id/shift_date —
// resolve name+email for a batch of nurse_ids in one query, same
// profile_id-then-name-match COALESCE chain used throughout the app.
async function emailMissedShiftNurses(rows, label) {
  if (!rows.length) return;
  const nurseIds = [...new Set(rows.map((r) => r.nurse_id))];
  const { rows: people } = await pool
    .query(
      `SELECT n.id AS nurse_id, n.name, p.email
       FROM nurses n
       JOIN profiles p ON p.id = COALESCE(
         n.profile_id,
         (SELECT id FROM profiles WHERE LOWER(full_name) = LOWER(n.name) LIMIT 1)
       )
       WHERE n.id = ANY($1)`,
      [nurseIds],
    )
    .catch(() => ({ rows: [] }));
  const byId = Object.fromEntries(people.map((p) => [p.nurse_id, p]));

  let sentCount = 0;
  for (const row of rows) {
    const person = byId[row.nurse_id];
    if (!person?.email) continue;
    const shiftLabel = escapeReminderHtml(
      row.scheduling_definition?.name ?? SHIFT_TYPE_LABELS[row.shift_type] ?? row.shift_type,
    );
    sendMail({
      to: person.email,
      subject: `Missed shift recorded — ${fmtShiftDate(row.shift_date)}`,
      title: "Missed shift recorded",
      bodyHtml: `<p>Hi ${person.name ?? "there"},</p><p>Your <strong>${shiftLabel}</strong> shift on ${fmtShiftDate(row.shift_date)} has been recorded as missed — no sign-in was received before the shift ended, so no hours were logged.</p><p>If this isn't correct, please contact your supervisor.</p>`,
      ctaText: "Open Shift Page",
      ctaUrl: portalUrl("/shift"),
    }).catch(() => {});
    sentCount++;
  }

  if (sentCount > 0) {
    await pool
      .query(`INSERT INTO audit_logs (actor_name, action, target) VALUES ('system', $1, $2)`, [
        "Missed shift emails sent",
        `${sentCount} ${label} email(s)`,
      ])
      .catch((err) =>
        console.error("[auto-end] missed-shift email audit log failed:", err.message),
      );
  }
}

// Arbitrary fixed key for this job's mutex. The API runs as multiple PM2 instances
// behind one port (see db.js), and node-cron's "*/5 * * * *" fires in every
// process at the same wall-clock tick — without this lock, every instance would
// race to auto-end/miss/credit the same rows concurrently.
const AUTO_END_LOCK_KEY = 729312;

async function autoEndOverdueShifts() {
  const lockClient = await pool.connect();
  try {
    const { rows: lockRows } = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [
      AUTO_END_LOCK_KEY,
    ]);
    if (!lockRows[0].locked) return; // another instance already holds the lock this tick

    await runAutoEndOverdueShifts();
  } catch (err) {
    console.error("[auto-end] Error:", err.message);
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock($1)", [AUTO_END_LOCK_KEY]).catch(() => {});
    lockClient.release();
  }
}

async function runAutoEndOverdueShifts() {
  try {
    // Automatic mode ends shifts at their scheduled end. Manual mode leaves
    // them for staff to clock out, closing only shifts nobody clocked out of
    // (credited to the scheduled end, no overtime) after the configured hours.
    const shiftEnd = await getShiftEndSettings(pool);
    const manual = shiftEnd.mode === "manual";
    const result = await pool.query(
      `
      UPDATE shift_logs
      SET
        ended_at     = expected_end_at,
        end_method   = $1,
        hours_logged = CASE WHEN scheduling_definition IS NOT NULL THEN configured_attendance_hours(scheduling_definition,started_at,expected_end_at) ELSE ROUND(
          EXTRACT(EPOCH FROM (expected_end_at - started_at)) / 3600 * 100
        ) / 100 END
      WHERE ended_at IS NULL
        AND expected_end_at + make_interval(hours => $2) < NOW()
      RETURNING id, nurse_id, hours_logged, is_locum, is_swap
    `,
      [manual ? "not_clocked_out" : "auto", manual ? shiftEnd.close_forgotten_after_hours : 0],
    );

    for (const row of result.rows) {
      if (!row.is_locum && !row.is_swap && row.hours_logged > 0) {
        await pool
          .query("SELECT increment_nurse_hours($1, $2)", [row.nurse_id, row.hours_logged])
          .catch((err) =>
            console.error(`[auto-end] hours increment failed for ${row.nurse_id}:`, err.message),
          );
      }
    }

    if (result.rowCount > 0) {
      console.log(
        `[auto-end] ${new Date().toISOString()} — closed ${result.rowCount} overdue shift(s)`,
      );
      await pool
        .query(
          `INSERT INTO audit_logs (actor_name, action, target)
           VALUES ('system', $1, $2)`,
          [
            manual ? "Shifts closed (not clocked out)" : "Shifts auto-ended",
            `${result.rowCount} shift(s) closed`,
          ],
        )
        .catch((err) => console.error("[auto-end] audit log failed:", err.message));
    }

    // Record missed shifts: published assignments in the past with no shift log at all.
    // Idempotent — the NOT EXISTS guard skips already-recorded rows.
    // A missed shift can itself be a locum-covered one (the locum nurse accepted
    // the request but never clocked in) — matched via locum_requests the same way
    // rota.tsx's locumCellSet does (status = 'filled', accepted_by_nurse_id + shift_date),
    // so it's flagged is_locum = true instead of silently looking like a regular no-show.
    const configuredMissed = await recordConfiguredMissedShifts(pool);
    for (const error of configuredMissed.errors)
      console.error("[auto-end] Skipped unresolved assignment", error.assignmentId, error.error);
    await emailMissedShiftNurses(configuredMissed.rows, "configured missed shift");
    const missed = await pool.query(`
      INSERT INTO shift_logs
        (nurse_id, shift_date, shift_type, started_at, expected_end_at, ended_at,
         period_start, hours_logged, is_missed, is_leave, is_locum, locum_request_id, is_swap)
      SELECT
        sa.nurse_id,
        sa.shift_date,
        (CASE WHEN sa.shift IN ('N', 'NC') THEN 'N' ELSE 'M' END)::text AS shift_type,
        CASE WHEN sa.shift IN ('N', 'NC')
          THEN (sa.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos'
          ELSE (sa.shift_date::timestamp + INTERVAL '8 hours') AT TIME ZONE 'Africa/Lagos'
        END AS started_at,
        CASE WHEN sa.shift IN ('N', 'NC')
          THEN (sa.shift_date::timestamp + INTERVAL '1 day 8 hours') AT TIME ZONE 'Africa/Lagos'
          ELSE (sa.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos'
        END AS expected_end_at,
        CASE WHEN sa.shift IN ('N', 'NC')
          THEN (sa.shift_date::timestamp + INTERVAL '1 day 8 hours') AT TIME ZONE 'Africa/Lagos'
          ELSE (sa.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos'
        END AS ended_at,
        COALESCE(rota_period_start(sa.shift_date::date), sa.shift_date)                           AS period_start,
        0                           AS hours_logged,
        true                        AS is_missed,
        false                       AS is_leave,
        lr.id IS NOT NULL           AS is_locum,
        lr.id                       AS locum_request_id,
        false                       AS is_swap
      FROM shift_assignments sa
      LEFT JOIN locum_requests lr
        ON lr.status = 'filled'
       AND lr.accepted_by_nurse_id = sa.nurse_id
       AND lr.shift_date = sa.shift_date
      WHERE sa.status = 'published'
        AND COALESCE(sa.shift_definition_run_id,sa.scheduling_run_id) IS NULL
        AND (
          (sa.shift NOT IN ('N', 'NC') AND (sa.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos' < NOW())
          OR (sa.shift IN ('N', 'NC') AND (sa.shift_date::timestamp + INTERVAL '1 day 8 hours') AT TIME ZONE 'Africa/Lagos' < NOW())
        )
        AND sa.shift NOT IN ('LEAVE', 'OFF')
        AND NOT EXISTS (
          SELECT 1 FROM shift_logs sl
          WHERE sl.nurse_id = sa.nurse_id
            AND sl.shift_date = sa.shift_date
        )
      RETURNING nurse_id, shift_date, shift_type
    `);
    if (missed.rowCount > 0) {
      console.log(
        `[auto-end] ${new Date().toISOString()} — recorded ${missed.rowCount} missed shift(s)`,
      );
      await emailMissedShiftNurses(missed.rows, "missed shift").catch((err) =>
        console.error("[auto-end] missed-shift email batch failed:", err.message),
      );
    }

    // Record missed LOCUM shifts. Accepting a locum request never creates a
    // shift_assignments row (locum.js never touches that table — the frontend
    // resolves "today's shift" for a locum nurse straight from locum_requests,
    // see shift.tsx's todayLocum query), so the block above can't see these at
    // all. Scan filled locum_requests directly instead: if the shift has ended
    // and the accepted nurse never has a shift_logs row for that date, they
    // missed it — recorded the same way as a regular missed shift, but flagged
    // is_locum = true so it's clearly a missed *locum* shift, not a no-show on
    // their own roster.
    const missedLocum = await pool.query(`
      INSERT INTO shift_logs
        (nurse_id, shift_date, shift_type, started_at, expected_end_at, ended_at,
         period_start, hours_logged, is_missed, is_leave, is_locum, locum_request_id, is_swap)
      SELECT
        lr.accepted_by_nurse_id,
        lr.shift_date,
        (CASE WHEN lr.shift IN ('N', 'NC') THEN 'N' ELSE 'M' END)::text AS shift_type,
        CASE WHEN lr.shift IN ('N', 'NC')
          THEN (lr.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos'
          ELSE (lr.shift_date::timestamp + INTERVAL '8 hours') AT TIME ZONE 'Africa/Lagos'
        END AS started_at,
        CASE WHEN lr.shift IN ('N', 'NC')
          THEN (lr.shift_date::timestamp + INTERVAL '1 day 8 hours') AT TIME ZONE 'Africa/Lagos'
          ELSE (lr.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos'
        END AS expected_end_at,
        CASE WHEN lr.shift IN ('N', 'NC')
          THEN (lr.shift_date::timestamp + INTERVAL '1 day 8 hours') AT TIME ZONE 'Africa/Lagos'
          ELSE (lr.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos'
        END AS ended_at,
        COALESCE(rota_period_start(lr.shift_date::date), lr.shift_date)                           AS period_start,
        0                           AS hours_logged,
        true                        AS is_missed,
        false                       AS is_leave,
        true                        AS is_locum,
        lr.id                       AS locum_request_id,
        false                       AS is_swap
      FROM locum_requests lr
      WHERE lr.status = 'filled'
        AND lr.accepted_by_nurse_id IS NOT NULL
        AND (
          (lr.shift NOT IN ('N', 'NC') AND (lr.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos' < NOW())
          OR (lr.shift IN ('N', 'NC') AND (lr.shift_date::timestamp + INTERVAL '1 day 8 hours') AT TIME ZONE 'Africa/Lagos' < NOW())
        )
        AND NOT EXISTS (
          SELECT 1 FROM shift_logs sl
          WHERE sl.nurse_id = lr.accepted_by_nurse_id
            AND sl.shift_date = lr.shift_date
        )
        -- Configured cells carry saved timings; configured missed-shift handling
        -- records those locum no-shows instead of these legacy 08:00/17:00 times.
        AND NOT EXISTS (
          SELECT 1 FROM shift_assignments ca
          WHERE ca.nurse_id = lr.accepted_by_nurse_id
            AND ca.shift_date = lr.shift_date
            AND COALESCE(ca.shift_definition_run_id, ca.scheduling_run_id) IS NOT NULL
        )
      RETURNING nurse_id, shift_date, shift_type
    `);
    if (missedLocum.rowCount > 0) {
      console.log(
        `[auto-end] ${new Date().toISOString()} — recorded ${missedLocum.rowCount} missed locum shift(s)`,
      );
      await emailMissedShiftNurses(missedLocum.rows, "missed locum shift").catch((err) =>
        console.error("[auto-end] missed-locum-shift email batch failed:", err.message),
      );
    }

    // Credit approved leave hours for dates that have now arrived.
    // At approval time, only past/today shifts are credited immediately; future shifts
    // land here once their shift_date reaches CURRENT_DATE.
    const configuredLeave = await creditConfiguredLeave(pool);
    for (const error of configuredLeave.errors)
      console.error(
        "[auto-end] Skipped unresolved leave assignment",
        error.assignmentId,
        error.error,
      );
    const leaveCredit = await pool.query(`
      INSERT INTO shift_logs
        (nurse_id, shift_date, shift_type,
         started_at, expected_end_at, ended_at,
         period_start, hours_logged,
         is_leave, is_missed, is_locum, is_swap,
         leave_request_id)
      SELECT
        sa.nurse_id,
        sa.shift_date,
        CASE WHEN sa.pre_leave_shift IN ('N', 'NC') THEN 'N' ELSE 'M' END::text,
        CASE WHEN sa.pre_leave_shift IN ('N', 'NC')
          THEN (sa.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos'
          ELSE (sa.shift_date::timestamp + INTERVAL '8 hours') AT TIME ZONE 'Africa/Lagos'
        END,
        CASE WHEN sa.pre_leave_shift IN ('N', 'NC')
          THEN (sa.shift_date::timestamp + INTERVAL '1 day 8 hours') AT TIME ZONE 'Africa/Lagos'
          ELSE (sa.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos'
        END,
        CASE WHEN sa.pre_leave_shift IN ('N', 'NC')
          THEN (sa.shift_date::timestamp + INTERVAL '1 day 8 hours') AT TIME ZONE 'Africa/Lagos'
          ELSE (sa.shift_date::timestamp + INTERVAL '17 hours') AT TIME ZONE 'Africa/Lagos'
        END,
        COALESCE(rota_period_start(sa.shift_date::date), sa.shift_date),
        CASE WHEN sa.pre_leave_shift IN ('N', 'NC') THEN 15 ELSE 9 END,
        true,
        false,
        false,
        false,
        lr.id
      FROM shift_assignments sa
      JOIN leave_requests lr
        ON lr.nurse_id = sa.nurse_id
        AND sa.shift_date BETWEEN lr.from_date AND lr.to_date
        AND lr.status = 'Approved'
        AND lr.type != 'Swap'
      WHERE sa.shift = 'LEAVE'
        AND COALESCE(sa.shift_definition_run_id,sa.scheduling_run_id) IS NULL
        AND sa.status = 'published'
        AND sa.shift_date <= CURRENT_DATE
        AND sa.pre_leave_shift IN ('M', 'MWC', 'N', 'NC')
        AND NOT EXISTS (
          SELECT 1 FROM shift_logs sl
          WHERE sl.nurse_id = sa.nurse_id
            AND sl.shift_date = sa.shift_date
            AND sl.is_leave = true
        )
      RETURNING nurse_id, hours_logged
    `);

    for (const row of leaveCredit.rows) {
      if (row.hours_logged > 0) {
        await pool
          .query("SELECT increment_nurse_hours($1, $2)", [row.nurse_id, row.hours_logged])
          .catch((err) =>
            console.error(
              `[auto-end] leave hours increment failed for ${row.nurse_id}:`,
              err.message,
            ),
          );
      }
    }

    if (leaveCredit.rowCount > 0) {
      console.log(
        `[auto-end] ${new Date().toISOString()} — credited ${leaveCredit.rowCount} leave shift(s)`,
      );
    }
  } catch (err) {
    console.error("[auto-end] Error:", err.message);
  }
}

function startAutoEndJob() {
  // Every run happens once per hospital, inside that hospital's data context.
  const tick = () =>
    forEachHospital(pool, () => autoEndOverdueShifts()).catch((err) =>
      console.error("[auto-end-shifts] hospital loop failed:", err.message),
    );
  // Run once immediately on startup to catch any shifts that ended while the server was down.
  tick();
  // Then run every 5 minutes via cron.
  cron.schedule("*/5 * * * *", tick);
  console.log("[auto-end] Shift auto-end job started (runs every 5 minutes)");
}

module.exports = { startAutoEndJob };
