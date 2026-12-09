const { sendMail, portalUrl } = require("./mailer");

// When a nurse clocks out late and gives a reason (manual clock-out), the
// overtime awaits review on Reports → Clock-outs & Overtime. Email the chief
// matron(s) at the nurse's site, the CNO(s) and HR so it gets reviewed.
const SITE_ROLES = ["chief_matron"];
const HOSPITAL_ROLES = ["cno", "hr_admin"];

const escapeHtml = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

function fmtMinutes(total) {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
}

const LAGOS = { timeZone: "Africa/Lagos" };
const fmtDay = (ymd) =>
  new Date(`${String(ymd).slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
const fmtClock = (instant) =>
  new Date(instant).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...LAGOS });

/** Active matrons at the facility, CNOs and HR; never the nurse themself. */
async function overtimeRecipients(db, { facility, nurseProfileId }) {
  const { rows } = await db.query(
    `SELECT DISTINCT p.id, p.email
     FROM profiles p
     JOIN user_roles ur ON ur.user_id = p.id
     WHERE p.is_active = true AND p.email IS NOT NULL AND p.email <> ''
       AND p.id IS DISTINCT FROM $3::uuid
       AND (
         ur.role::text = ANY($1::text[])
         OR (ur.role::text = ANY($2::text[]) AND EXISTS (
           SELECT 1 FROM nurses n
           WHERE n.facility = $4
             AND (n.profile_id = p.id OR (n.profile_id IS NULL AND LOWER(n.name) = LOWER(p.full_name)))
         ))
       )`,
    [HOSPITAL_ROLES, SITE_ROLES, nurseProfileId ?? null, facility ?? null],
  );
  return rows;
}

async function notifyOvertimePending(db, logId) {
  const {
    rows: [log],
  } = await db.query(
    `SELECT sl.shift_date::text AS shift_date, sl.shift_type, sl.expected_end_at, sl.actual_ended_at,
            sl.overtime_minutes, sl.late_clock_out_reason,
            sl.scheduling_definition->>'name' AS shift_name,
            n.name, n.facility, n.ward, n.profile_id
     FROM shift_logs sl JOIN nurses n ON n.id = sl.nurse_id
     WHERE sl.id = $1 AND sl.overtime_status = 'pending'`,
    [logId],
  );
  if (!log?.overtime_minutes) return { sent: 0 };
  const recipients = await overtimeRecipients(db, {
    facility: log.facility,
    nurseProfileId: log.profile_id,
  });
  const shift =
    log.shift_name ??
    (log.shift_type === "M" ? "Morning" : log.shift_type === "N" ? "Night" : log.shift_type);
  const ward = log.ward ? String(log.ward).split("|")[0] : null;
  const place = [ward, log.facility].filter(Boolean).map(escapeHtml).join(", ");
  const bodyHtml =
    `<p><strong>${escapeHtml(log.name)}</strong>${place ? ` (${place})` : ""} clocked out ` +
    `<strong>${fmtMinutes(log.overtime_minutes)}</strong> after the scheduled end of their ` +
    `${escapeHtml(shift)} shift on ${fmtDay(log.shift_date)}.</p>` +
    `<p>Scheduled end: ${fmtClock(log.expected_end_at)} · Clocked out: ${fmtClock(log.actual_ended_at)}</p>` +
    `<p>Reason given: “${escapeHtml(log.late_clock_out_reason)}”</p>` +
    `<p>Approve or reject the overtime on the Clock-outs &amp; Overtime tab of the Reports page. ` +
    `Approved overtime is recorded separately from normal hours; if rejected, only the normal hours count.</p>`;
  await Promise.all(
    recipients.map(({ email }) =>
      sendMail({
        to: email,
        subject: `Overtime to review — ${log.name}, ${fmtDay(log.shift_date)}`,
        title: "Overtime awaiting approval",
        bodyHtml,
        ctaText: "Review overtime",
        ctaUrl: portalUrl("/reports?tab=clock-outs"),
      }).catch(() => {}),
    ),
  );
  if (recipients.length)
    await db
      .query(`INSERT INTO audit_logs (actor_name, action, target) VALUES ('system', $1, $2)`, [
        "Overtime review emails sent",
        `${log.name} · ${log.shift_date} · ${recipients.length} recipient(s)`,
      ])
      .catch(() => {});
  return { sent: recipients.length };
}

module.exports = { notifyOvertimePending, overtimeRecipients };
