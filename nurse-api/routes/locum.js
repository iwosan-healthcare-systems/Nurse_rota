const { claimLocum } = require("../lib/claim-locum");
const { locumShiftOptions } = require("../lib/locum-shift-options");
const { readAssessment, ASSESSMENT_FIELDS } = require("../lib/ward-assessment");
const { getLocumMinNoticeHours } = require("../lib/leave-settings");
const { wardQuestions, readAnswers } = require("../lib/locum-questions");
const router = require("express").Router();
const pool = require("../db");
const { requireCapability } = require("../middleware/capability");
const { sendMail, portalUrl } = require("../lib/mailer");
const { activeApprovers } = require("../lib/approver-recipients");
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

function fmtShiftDate(d) {
  return new Date(String(d).slice(0, 10) + "T00:00:00").toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

async function profileEmail(userId) {
  if (!userId) return null;
  const { rows } = await pool.query("SELECT email FROM profiles WHERE id = $1", [userId]);
  return rows[0]?.email ?? null;
}

// Resolves a nurses.id to an email: their login profile (profile_id link,
// then name match, as used throughout the jobs/routes), falling back to the
// email on the staff record so staff without a linked login still hear.
async function nurseEmail(nurseId) {
  if (!nurseId) return null;
  const { rows } = await pool.query(
    `SELECT COALESCE(
       (SELECT NULLIF(p.email, '') FROM nurses n JOIN profiles p ON p.id = n.profile_id WHERE n.id = $1),
       (SELECT NULLIF(p.email, '') FROM nurses n JOIN profiles p ON LOWER(p.full_name) = LOWER(n.name) WHERE n.id = $1 AND p.email <> '' LIMIT 1),
       (SELECT NULLIF(n.email, '') FROM nurses n WHERE n.id = $1)
     ) AS email`,
    [nurseId],
  );
  return rows[0]?.email ?? null;
}

const escapeHtml = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

// Who hears that a nurse accepted a locum shift: whoever requested it and the
// active chief matron(s) at the request's facility.
async function locumMatronEmails(request) {
  const { rows } = await pool.query(
    `SELECT DISTINCT p.email FROM profiles p
     WHERE p.is_active = true AND p.email IS NOT NULL AND p.email <> ''
       AND (
         p.id = $1
         OR EXISTS (
           SELECT 1 FROM user_roles ur WHERE ur.user_id = p.id AND ur.role::text = 'chief_matron'
             AND EXISTS (
               SELECT 1 FROM nurses n WHERE n.facility = $2
                 AND (n.profile_id = p.id OR (n.profile_id IS NULL AND LOWER(n.name) = LOWER(p.full_name)))
             )
         )
       )`,
    [request.requested_by ?? null, request.facility ?? null],
  );
  return rows.map((r) => r.email);
}

// ── Locum Requests ────────────────────────────────────────────

router.get(
  "/requests",
  wrap(async (req, res) => {
    const conditions = [];
    const params = [];

    if (req.query.status) {
      conditions.push(`status = $${params.length + 1}`);
      params.push(req.query.status);
    }
    if (req.query.facility) {
      conditions.push(`facility = $${params.length + 1}`);
      params.push(req.query.facility);
    }
    if (req.query.requested_by) {
      conditions.push(`requested_by = $${params.length + 1}`);
      params.push(req.query.requested_by);
    }
    if (req.query.shift_date) {
      conditions.push(`shift_date = $${params.length + 1}`);
      params.push(req.query.shift_date);
    }
    if (req.query.from) {
      conditions.push(`shift_date >= $${params.length + 1}`);
      params.push(req.query.from);
    }
    if (req.query.to) {
      conditions.push(`shift_date <= $${params.length + 1}`);
      params.push(req.query.to);
    }
    if (req.query.accepted_by_nurse_id) {
      conditions.push(`accepted_by_nurse_id = $${params.length + 1}`);
      params.push(req.query.accepted_by_nurse_id);
    }
    // Batch-fetch by request id — used by the notification bell to resolve
    // details (ward, shift, accepting nurse) for a set of unread notif_keys
    // that each carry a locum_requests.id suffix.
    if (req.query.ids) {
      conditions.push(`id = ANY($${params.length + 1})`);
      params.push(req.query.ids.split(","));
    }

    const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
    let query = `SELECT * FROM locum_requests ${where} ORDER BY created_at DESC`;
    if (req.query.limit) {
      query += ` LIMIT $${params.length + 1}`;
      params.push(parseInt(req.query.limit, 10));
    }
    const { rows } = await pool.query(query, params);
    res.json(rows);
  }),
);

// Shift choices for a new request: the activated configuration's definitions,
// or the legacy Morning/Night pair when the facility has none for that date.
router.get(
  "/shift-options",
  wrap(async (req, res) => {
    if (!req.query.facility || !req.query.date)
      return res.status(400).json({ error: "facility and date required" });
    try {
      res.json(await locumShiftOptions(pool, req.query.facility, req.query.date));
    } catch (error) {
      if (error.status !== 400) throw error;
      res.status(400).json({ error: error.message });
    }
  }),
);

router.post(
  "/requests",
  requireCapability("request_locum", ["admin", "chief_matron"]),
  wrap(async (req, res) => {
    const { shift_date, shift, facility, ward, requested_by, requested_by_name, role_needed } =
      req.body;
    if (!shift_date || !shift || !facility || !ward || !requested_by || !requested_by_name)
      return res.status(400).json({ error: "Missing required fields" });
    // Lagoon's original census questions, or the questions set for this ward.
    const asked = await wardQuestions(pool, facility, ward);
    let assessment = {
      unitKind: null,
      values: Object.fromEntries(ASSESSMENT_FIELDS.map((f) => [f, null])),
    };
    let answers = null;
    if (asked.original) {
      assessment = readAssessment(ward, req.body);
      if (assessment.missing.length)
        return res
          .status(400)
          .json({ error: "Answer every ward assessment question with a whole number" });
    } else {
      const read = readAnswers(asked.questions, req.body.assessment_answers);
      if (read.error) return res.status(400).json({ error: read.error });
      answers = read.answers;
    }

    const options = await locumShiftOptions(pool, facility, String(shift_date).slice(0, 10));
    const option = options.shifts.find((s) => s.code === shift);
    if (!option)
      return res
        .status(422)
        .json({ error: `Shift ${shift} is not available for ${facility} on this date` });
    const minNoticeHours = await getLocumMinNoticeHours();
    if (Date.parse(option.startsAt) - Date.now() < minNoticeHours * 3600000)
      return res.status(400).json({ error: `Locum requests require at least ${minNoticeHours} hours' notice` });

    const nursesNeeded = parseInt(req.body.nurses_needed, 10) || 1;
    const { rows } = await pool.query(
      `INSERT INTO locum_requests
     (shift_date, shift, facility, ward, nurses_in_ward, unit_kind, icu_patients, hdu_patients,
      nicu_patients, scbu_patients, ward_patients, nurse_interns, ews_over_3,
      requested_by, requested_by_name, nurses_needed, role_needed, shift_name, shift_starts_at,
      assessment_answers)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
      [
        shift_date,
        shift,
        facility,
        ward,
        assessment.values.nurses_in_ward,
        assessment.unitKind,
        assessment.values.icu_patients,
        assessment.values.hdu_patients,
        assessment.values.nicu_patients,
        assessment.values.scbu_patients,
        assessment.values.ward_patients,
        assessment.values.nurse_interns,
        assessment.values.ews_over_3,
        requested_by,
        requested_by_name,
        nursesNeeded,
        role_needed || null,
        option.name,
        option.startsAt,
        answers && JSON.stringify(answers),
      ],
    );
    const created = rows[0];
    res.status(201).json(created);

    // Whoever approves locum requests here gets both the bell and the email.
    (async () => {
      const approvers = await activeApprovers(pool, "approve_locum", ["admin", "cno"]);
      await pool
        .query(
          `INSERT INTO notification_state (user_id, notif_key, is_read)
           SELECT unnest($1::uuid[]), $2, false
           ON CONFLICT (user_id, notif_key) DO UPDATE SET is_read = false, updated_at = NOW()`,
          [approvers.map((p) => p.id), `locum_review_${created.id}`],
        )
        .catch((err) => console.error("[locum] review bell failed:", err.message));
      for (const { email } of approvers) {
        if (!email) continue;
        sendMail({
          to: email,
          subject: `New locum shift request — ${created.ward}`,
          title: "New locum shift request",
          bodyHtml: `<p><strong>${created.requested_by_name}</strong> requested a ${created.shift_name ?? created.shift} locum shift for <strong>${created.ward}</strong> · ${created.facility} on ${fmtShiftDate(created.shift_date)}.</p>`,
          ctaText: "Review Request",
          ctaUrl: portalUrl("/locum"),
        }).catch(() => {});
      }
    })().catch(() => {});
  }),
);

router.patch(
  "/requests/:id",
  requireCapability("review_locum_request", ["admin", "cno", "chief_matron"]),
  wrap(async (req, res) => {
    // Claimant fields are written only by the claim endpoint, together with the
    // claimant's rota cell; review edits must not rewrite them.
    const allowed = [
      "status",
      "reviewed_by",
      "reviewed_by_name",
      "reviewed_at",
      "decline_reason",
      "nurses_needed",
      "role_needed",
    ];
    const fields = Object.keys(req.body).filter((k) => allowed.includes(k));
    if (!fields.length) return res.status(400).json({ error: "No valid fields to update" });
    if (fields.includes("status") && !["approved", "declined", "pending"].includes(req.body.status))
      return res.status(409).json({
        error: "Invites, claims and expiry set this status; it cannot be changed directly",
      });

    const client = await pool.connect();
    let updated;
    try {
      await client.query("BEGIN");
      const {
        rows: [current],
      } = await client.query("SELECT status FROM locum_requests WHERE id=$1 FOR UPDATE", [
        req.params.id,
      ]);
      if (!current) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Locum request not found" });
      }
      // Once invites go out, accepted nurses' rota cells already depend on this
      // request, so only pending/approved requests remain editable here.
      if (!["pending", "approved"].includes(current.status)) {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ error: `A ${current.status.replace("_", " ")} locum request cannot be edited` });
      }
      const sets = fields.map((f, i) => `${f} = $${i + 1}`);
      sets.push("updated_at = NOW()");
      const values = fields.map((f) => req.body[f]);
      values.push(req.params.id);
      const { rows } = await client.query(
        `UPDATE locum_requests SET ${sets.join(", ")} WHERE id = $${values.length} RETURNING *`,
        values,
      );
      await client.query("COMMIT");
      updated = rows[0];
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    res.json(updated);

    if (
      fields.includes("status") &&
      (updated.status === "approved" || updated.status === "declined")
    ) {
      // Decided: clear the review bell for everyone who could have decided it.
      pool
        .query(
          "UPDATE notification_state SET is_read = true, updated_at = NOW() WHERE notif_key = $1 AND NOT is_read",
          [`locum_review_${updated.id}`],
        )
        .catch(() => {});
      (async () => {
        const email = await profileEmail(updated.requested_by);
        if (!email) return;
        const approved = updated.status === "approved";
        sendMail({
          to: email,
          subject: `Locum request ${approved ? "approved" : "declined"} — ${updated.ward}`,
          title: `Locum request ${approved ? "approved" : "declined"}`,
          bodyHtml: approved
            ? `<p>Your locum request for <strong>${updated.ward}</strong> · ${updated.shift_name ?? updated.shift} on ${fmtShiftDate(updated.shift_date)} was approved. Send invites to off-duty nurses to fill it.</p>`
            : `<p>Your locum request for <strong>${updated.ward}</strong> · ${updated.shift_name ?? updated.shift} on ${fmtShiftDate(updated.shift_date)} was declined${updated.decline_reason ? ` — "${updated.decline_reason}"` : ""}.</p>`,
          ctaText: "Open Bank Shift (Locum)",
          ctaUrl: portalUrl("/locum"),
        }).catch(() => {});
      })().catch(() => {});
    }
  }),
);

// Atomic claim: supports nurses_needed > 1.
// Returns the updated request, or null if no spots remain.
// Checks accepted-invite count atomically so concurrent claims can't over-fill.
router.post(
  "/requests/:id/claim",
  wrap(async (req, res) => {
    // Derive nurse identity from the authenticated user — never trust the body for this.
    // Try profile_id first (direct link); fall back to name match and auto-save the link.
    let { rows: nurseRows } = await pool.query(
      "SELECT id, name FROM nurses WHERE profile_id = $1 LIMIT 1",
      [req.user.userId],
    );
    if (!nurseRows[0]) {
      const { rows: byName } = await pool.query(
        "SELECT id, name FROM nurses WHERE LOWER(name) = LOWER((SELECT full_name FROM profiles WHERE id = $1)) LIMIT 1",
        [req.user.userId],
      );
      if (byName[0]) {
        nurseRows = byName;
        pool
          .query("UPDATE nurses SET profile_id = $1 WHERE id = $2", [req.user.userId, byName[0].id])
          .catch(() => {});
      }
    }
    if (!nurseRows[0])
      return res.status(403).json({ error: "Nurse record not found for this account" });

    const { id: nurseId, name: nurseName } = nurseRows[0];

    let updated;
    try {
      updated = await claimLocum(pool, req.params.id, nurseId, nurseName, {
        userId: req.user.userId,
        name: req.user.full_name ?? nurseName,
      });
    } catch (error) {
      if (error.code !== "LOCUM_ROTA_CONFLICT") throw error;
      return res.status(409).json({ error: error.message, code: error.code });
    }
    res.json(updated);

    // Every acceptance: email the requesting matron and the facility's chief
    // matron(s). When the last place is filled, the reviewing CNO hears too,
    // and nurses whose invites are now moot are told.
    if (
      updated &&
      !updated.already_claimed &&
      (updated.status === "filled" || updated.status === "invites_sent")
    ) {
      (async () => {
        const filled = updated.status === "filled";
        const {
          rows: [{ accepted }],
        } = await pool.query(
          "SELECT COUNT(*)::int AS accepted FROM locum_invites WHERE locum_request_id = $1 AND status = 'accepted'",
          [req.params.id],
        );
        const needed = Number(updated.nurses_needed) || 1;
        const recipients = new Set(await locumMatronEmails(updated));
        if (filled && updated.reviewed_by) {
          const reviewer = await profileEmail(updated.reviewed_by);
          if (reviewer) recipients.add(reviewer);
        }
        const shift = escapeHtml(updated.shift_name ?? updated.shift);
        const ward = escapeHtml(updated.ward);
        const progress =
          needed > 1
            ? ` ${filled ? "All" : accepted} of ${needed} places ${filled ? "are now" : "are"} filled${filled ? "." : `; ${needed - accepted} still open.`}`
            : "";
        for (const email of recipients) {
          sendMail({
            to: email,
            subject: `${filled ? "Locum shift filled" : "Locum shift accepted"} — ${updated.ward}, ${fmtShiftDate(updated.shift_date)}`,
            title: filled ? "Locum shift filled" : "Locum shift accepted",
            bodyHtml: `<p><strong>${escapeHtml(nurseName)}</strong> accepted the ${shift} locum shift for <strong>${ward}</strong>${updated.facility ? ` · ${escapeHtml(updated.facility)}` : ""} on ${fmtShiftDate(updated.shift_date)}.${progress}</p>`,
            ctaText: "Open Bank Shift (Locum)",
            ctaUrl: portalUrl("/locum"),
          }).catch(() => {});
        }
        if (!filled) return;

        // Other nurses whose invite for this request is now moot.
        const { rows: others } = await pool.query(
          `SELECT DISTINCT li.nurse_id FROM locum_invites li
            WHERE li.locum_request_id = $1 AND li.status = 'pending'`,
          [req.params.id],
        );
        for (const { nurse_id } of others) {
          const email = await nurseEmail(nurse_id);
          if (!email) continue;
          sendMail({
            to: email,
            subject: `Locum shift filled — ${updated.ward}`,
            title: "Locum shift already filled",
            bodyHtml: `<p>The ${updated.shift_name ?? updated.shift} locum shift for <strong>${updated.ward}</strong> on ${fmtShiftDate(updated.shift_date)} you were invited to has been filled by someone else.</p>`,
            ctaUrl: portalUrl("/locum"),
          }).catch(() => {});
        }
      })().catch(() => {});
    }
  }),
);

// ── Locum Invites ─────────────────────────────────────────────

router.get(
  "/invites",
  wrap(async (req, res) => {
    const conditions = [];
    const params = [];

    if (req.query.nurse_id) {
      conditions.push(`li.nurse_id = $${params.length + 1}`);
      params.push(req.query.nurse_id);
    }
    if (req.query.locum_request_id) {
      conditions.push(`li.locum_request_id = $${params.length + 1}`);
      params.push(req.query.locum_request_id);
    }
    if (req.query.status) {
      conditions.push(`li.status = $${params.length + 1}`);
      params.push(req.query.status);
    }
    if (req.query.facility) {
      conditions.push(`lr.facility = $${params.length + 1}`);
      params.push(req.query.facility);
    }
    // Batch-fetch by invite id — used by the notification bell to resolve
    // details for unread locum_flip_failed_ notif_keys.
    if (req.query.ids) {
      conditions.push(`li.id = ANY($${params.length + 1})`);
      params.push(req.query.ids.split(","));
    }

    const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
    const { rows } = await pool.query(
      `SELECT li.*, row_to_json(lr.*) as locum_request
     FROM locum_invites li
     LEFT JOIN locum_requests lr ON lr.id = li.locum_request_id
     ${where} ORDER BY li.created_at DESC`,
      params,
    );
    res.json(rows);
  }),
);

router.post(
  "/invites",
  requireCapability("send_locum_invites", ["admin", "chief_matron"]),
  wrap(async (req, res) => {
    const invites = Array.isArray(req.body) ? req.body : [req.body];
    if (!invites.length) return res.status(400).json({ error: "Invite data required" });

    const deduped = [];
    const seen = new Set();
    for (const invite of invites) {
      if (!invite?.locum_request_id || !invite?.nurse_id) continue;
      const key = `${invite.locum_request_id}:${invite.nurse_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push({
        ...invite,
        status: "pending",
      });
    }

    if (!deduped.length) return res.status(400).json({ error: "No valid invites to send" });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const requestIds = [...new Set(deduped.map((invite) => invite.locum_request_id))];
      for (const requestId of requestIds) {
        const { rows: requestRows } = await client.query(
          `UPDATE locum_requests
           SET status = 'invites_sent', updated_at = NOW()
           WHERE id = $1 AND status IN ('approved', 'invites_sent')
           RETURNING *`,
          [requestId],
        );
        if (!requestRows[0]) {
          throw new Error(`Locum request ${requestId} is not in an invite-sending state`);
        }
      }

      const results = [];
      for (const invite of deduped) {
        const { rows } = await client.query(
          `INSERT INTO locum_invites (locum_request_id, nurse_id, nurse_name, status)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (locum_request_id, nurse_id) DO NOTHING
         RETURNING *`,
          [invite.locum_request_id, invite.nurse_id, invite.nurse_name, invite.status],
        );
        if (rows[0]) results.push(rows[0]);
      }
      await client.query("COMMIT");
      res.status(201).json(results);

      (async () => {
        if (!results.length) return;
        // Invites in one batch usually share a request, but resolve per unique
        // id rather than assume — small batches, negligible extra cost.
        const requestIds = [...new Set(results.map((r) => r.locum_request_id))];
        const { rows: reqRows } = await pool.query(
          "SELECT * FROM locum_requests WHERE id = ANY($1)",
          [requestIds],
        );
        const reqById = new Map(reqRows.map((r) => [r.id, r]));
        let emailed = 0;
        const noEmail = [];
        for (const invite of results) {
          const lr = reqById.get(invite.locum_request_id);
          if (!lr) continue;
          const email = await nurseEmail(invite.nurse_id);
          if (!email) {
            noEmail.push(invite.nurse_name ?? invite.nurse_id);
            continue;
          }
          const needed = Number(lr.nurses_needed) || 1;
          sendMail({
            to: email,
            subject: `Locum shift invite — ${lr.ward}, ${fmtShiftDate(lr.shift_date)}`,
            title: "You've been invited to a locum shift",
            bodyHtml:
              `<p>Hi ${escapeHtml(invite.nurse_name ?? "there")},</p>` +
              `<p>You're off duty on ${fmtShiftDate(lr.shift_date)} and have been invited to cover a ` +
              `<strong>${escapeHtml(lr.shift_name ?? lr.shift)}</strong> locum shift for <strong>${escapeHtml(lr.ward)}</strong>` +
              `${lr.facility ? ` · ${escapeHtml(lr.facility)}` : ""}.</p>` +
              `<p>${needed > 1 ? `${needed} nurses are needed; places` : "The shift"} go${needed > 1 ? "" : "es"} to whoever accepts first. ` +
              `Open the Bank Shift (Locum) page to accept or decline.</p>`,
            ctaText: "Respond to Invite",
            ctaUrl: portalUrl("/locum"),
          }).catch(() => {});
          emailed++;
        }
        await pool
          .query(`INSERT INTO audit_logs (actor_name, action, target) VALUES ('system', $1, $2)`, [
            "Locum invite emails sent",
            `${emailed} emailed${noEmail.length ? `; no email address for ${noEmail.join(", ")}` : ""}`,
          ])
          .catch(() => {});
      })().catch(() => {});
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }),
);

// Bulk PATCH invites by filter (e.g. mark others unavailable after claim).
// Only callable by a manager, or by the nurse who just filled this request
// (proven by holding an accepted invite for it) — otherwise any authenticated
// user could invalidate other nurses' pending invites for a shift they never claimed.
router.patch(
  "/invites",
  wrap(async (req, res) => {
    if (req.body.status === "accepted")
      return res.status(409).json({ error: "Accept invites through the claim endpoint" });
    if (!req.query.locum_request_id)
      return res.status(400).json({ error: "locum_request_id required" });

    const userRoles = req.user?.roles || [];
    const isManager = userRoles.some((r) => ["admin", "cno", "chief_matron"].includes(r));
    if (!isManager) {
      const { rows: claimRows } = await pool.query(
        `SELECT 1 FROM locum_invites li
         WHERE li.locum_request_id = $1 AND li.status = 'accepted'
           AND li.nurse_id = COALESCE(
             (SELECT id FROM nurses WHERE profile_id = $2 LIMIT 1),
             (SELECT id FROM nurses WHERE LOWER(name) = LOWER((SELECT full_name FROM profiles WHERE id = $2)) LIMIT 1)
           )
         LIMIT 1`,
        [req.query.locum_request_id, req.user.userId],
      );
      if (!claimRows[0]) return res.status(403).json({ error: "Forbidden" });
    }

    const conditions = [];
    const params = [];

    if (req.query.locum_request_id) {
      conditions.push(`locum_request_id = $${params.length + 1}`);
      params.push(req.query.locum_request_id);
    }
    if (req.query.status) {
      conditions.push(`status = $${params.length + 1}`);
      params.push(req.query.status);
    }
    if (req.query.neq_id) {
      conditions.push(`id != $${params.length + 1}`);
      params.push(req.query.neq_id);
    }
    if (!conditions.length) return res.status(400).json({ error: "At least one filter required" });

    const allowed = ["status", "decline_reason", "responded_at"];
    const fields = Object.keys(req.body).filter((k) => allowed.includes(k));
    if (!fields.length) return res.status(400).json({ error: "No valid update fields" });

    const sets = fields.map((f, i) => `${f} = $${params.length + i + 1}`);
    const setValues = fields.map((f) => req.body[f]);

    await pool.query(
      `UPDATE locum_invites SET ${sets.join(", ")} WHERE ${conditions.join(" AND ")} ${fields.includes("status") ? "AND status <> 'accepted'" : ""}`,
      [...params, ...setValues],
    );
    res.json({ success: true });
  }),
);

router.patch(
  "/invites/:id",
  wrap(async (req, res) => {
    const allowed = ["status", "decline_reason", "responded_at"];
    const fields = Object.keys(req.body).filter((k) => allowed.includes(k));
    if (!fields.length) return res.status(400).json({ error: "No valid fields to update" });

    // A nurse may only accept/decline their own invite. Managers can override.
    const userRoles = req.user?.roles || [];
    const isManager = userRoles.some((r) => ["admin", "cno", "chief_matron"].includes(r));
    if (!isManager) {
      const { rows: inviteRows } = await pool.query(
        "SELECT nurse_id FROM locum_invites WHERE id = $1",
        [req.params.id],
      );
      if (!inviteRows[0]) return res.status(404).json({ error: "Invite not found" });

      let { rows: nurseRows } = await pool.query(
        "SELECT id FROM nurses WHERE profile_id = $1 LIMIT 1",
        [req.user.userId],
      );
      if (!nurseRows[0]) {
        nurseRows = (
          await pool.query(
            "SELECT id FROM nurses WHERE LOWER(name) = LOWER((SELECT full_name FROM profiles WHERE id = $1)) LIMIT 1",
            [req.user.userId],
          )
        ).rows;
      }
      if (!nurseRows[0] || nurseRows[0].id !== inviteRows[0].nurse_id) {
        return res.status(403).json({ error: "Forbidden" });
      }
    }

    const sets = fields.map((f, i) => `${f} = $${i + 1}`);
    const values = fields.map((f) => req.body[f]);
    values.push(req.params.id);

    const { rows } = await pool.query(
      `UPDATE locum_invites SET ${sets.join(", ")} WHERE id = $${values.length} ${req.body.status === "accepted" ? "AND status='accepted'" : fields.includes("status") ? "AND status <> 'accepted'" : ""} RETURNING *`,
      values,
    );
    if (!rows[0])
      return res
        .status(fields.includes("status") ? 409 : 404)
        .json({ error: "Invite unavailable or claim state changed. Reload before updating." });
    res.json(rows[0]);
  }),
);

module.exports = router;
