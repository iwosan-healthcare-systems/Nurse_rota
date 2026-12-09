import { createFileRoute, Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/PageHeader";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, api } from "@/lib/api";
import { fmtMinutes, minutesPastEnd, useShiftEndSettings } from "@/lib/shift-end";
import { rotaToday } from "@/lib/rota-window";
import {
  assignmentScheduledHours,
  assignmentTimeLabel,
  type AssignmentDefinition,
} from "@/lib/assignment-shift-definition";
import { fetchRotaPeriod, useCurrentRotaPeriod } from "@/lib/use-current-rota-period";
import { useAuth } from "@/lib/auth-context";
import { toast } from "sonner";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  CalendarDays,
  CheckCircle2,
  ChevronRight,
  Clock,
  Lock,
  MapPin,
  PlayCircle,
  StopCircle,
  Timer,
  Users,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Progress } from "@/components/ui/progress";
import { verifyLocationAndCaptureIp, type GpsSettings } from "@/lib/geo-fence";
import { FacilityChips } from "@/components/FacilityChips";
import { logAudit } from "@/lib/audit";

function fmtDate(d: string) {
  return new Date(d.slice(0, 10) + "T00:00:00").toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export const Route = createFileRoute("/_app/shift")({
  head: () => ({
    meta: [{ title: "Shift — Nurses Rota" }],
  }),
  component: ShiftPage,
});

type ShiftLog = {
  id: string;
  nurse_id: string;
  shift_date: string;
  shift_type: string;
  started_at: string;
  ended_at: string | null;
  expected_end_at: string;
  hours_logged: number | null;
  period_start: string;
  is_late: boolean;
  late_minutes: number | null;
  late_reason: string | null;
  is_locum: boolean;
  is_leave: boolean;
  leave_request_id: string | null;
  is_swap: boolean;
  swap_note: string | null;
  is_missed: boolean;
  // Manual clock-out (shift_end_settings.mode = "manual").
  actual_ended_at?: string | null;
  late_clock_out_reason?: string | null;
  overtime_minutes?: number | null;
  overtime_status?: "pending" | "approved" | "rejected" | null;
  overtime_approved_minutes?: number | null;
};

type Assignment = AssignmentDefinition & {
  id: string;
  shift: string;
  shift_date: string;
  ward: string | null;
  status: string;
  // Set when a switch moved this duty to another location.
  work_facility?: string | null;
};

type PeriodHours = {
  period_start: string;
  period_end: string;
  total_hours: number;
  total_shifts: number;
};

function todayYmd() {
  return rotaToday();
}

function fmtTime(iso: string) {
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function fmtDuration(ms: number) {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Convert decimal hours (e.g. 2.58) to "2h 35m" */
function fmtHours(decHours: number) {
  const h = Math.floor(decHours);
  const m = Math.round((decHours - h) * 60);
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/** Calculate the expected end timestamp for a shift started at `startedAt`. */
function calcExpectedEnd(shiftType: string, startedAt: Date): Date {
  const d = new Date(startedAt);
  if (shiftType === "M") {
    d.setHours(17, 0, 0, 0);
    // If started after 17:00 (late start) add a day grace
    if (d <= startedAt) d.setDate(d.getDate() + 1);
  } else {
    d.setDate(d.getDate() + 1);
    d.setHours(8, 0, 0, 0);
  }
  return d;
}

function hoursLogged(startedAt: string, endedAt: string) {
  const ms = new Date(endedAt).getTime() - new Date(startedAt).getTime();
  return Math.round((ms / 3600000) * 100) / 100;
}

function fmtHHMM(d: Date) {
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function isMorningShift(shift: string) {
  return shift === "M" || shift === "MWC";
}
function isNightShift(shift: string) {
  return shift === "N" || shift === "NC";
}
function isWorkShift(shift: string) {
  return isMorningShift(shift) || isNightShift(shift);
}
/** Configured cells carry their saved definition; any non-OFF/LEAVE code with one is work. */
function isWorkAssignment(a: Assignment) {
  if (a.shift === "OFF" || a.shift === "LEAVE") return false;
  return !!a.scheduled_shift || !!a.shift_definition_error || isWorkShift(a.shift);
}
/** Maps MWC→M and NC→N for shift_log recording; hospital-defined codes are logged as-is. */
function normalizeShiftType(shift: string): string {
  return isMorningShift(shift) ? "M" : isNightShift(shift) ? "N" : shift;
}
function shiftTypeLabel(code: string) {
  return code === "M" ? "Morning" : code === "N" ? "Night" : code;
}
function shiftLabel(shift: string) {
  if (shift === "M") return "Morning Shift";
  if (shift === "N") return "Night Shift";
  if (shift === "MWC") return "Morning Coverage";
  if (shift === "NC") return "Night Coverage";
  return "Shift";
}
function shiftTimeLabel(shift: string) {
  return isMorningShift(shift) ? "08:00 – 17:00" : "17:00 – 08:00";
}

function ShiftPage() {
  const { nurseId, fullName, activeRole, isStaffAccount } = useAuth();

  // All hooks must be called unconditionally (Rules of Hooks).
  // The management-role early return is placed after every hook call below.
  const qc = useQueryClient();
  const today = todayYmd();
  const [now, setNow] = useState(new Date());
  const autoEndingRef = useRef(false);
  const missedRecordedRef = useRef(false);
  const pendingGeoRef = useRef<{ lat: number; lng: number; ip: string | null } | null>(null);
  const [geoChecking, setGeoChecking] = useState(false);
  const [geoError, setGeoError] = useState<string | null>(null);
  // Guards against a double-tap / slow-network double-submit creating two shift logs.
  // Ref for synchronous re-entry check (state updates are async), state to drive the UI.
  const startingRef = useRef(false);
  const [starting, setStarting] = useState(false);
  const [lateDialog, setLateDialog] = useState<{
    open: boolean;
    reason: string;
    capturedMinutes: number;
  }>({ open: false, reason: "", capturedMinutes: 0 });
  // How shifts end at this hospital: automatically, or by staff clocking out.
  const { settings: shiftEnd, isLoading: shiftEndLoading } = useShiftEndSettings();
  const manualClockOut = shiftEnd.mode === "manual";
  // Clocking out after the scheduled end (manual mode) asks why.
  const [lateClockOut, setLateClockOut] = useState<{ open: boolean; reason: string }>({
    open: false,
    reason: "",
  });
  const [ending, setEnding] = useState(false);

  // Live clock tick every minute
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(t);
  }, []);

  // ── Queries ───────────────────────────────────────────────────────────────

  // Today's rota assignment — poll every 30 s so the Start Shift button unlocks
  // automatically once an admin publishes the rota without the nurse needing to reload.
  // Check yesterday first for a saved overnight window that is still active.
  const { data: queryAssignment } = useQuery<Assignment | null>({
    queryKey: ["my-assignment", nurseId, today],
    enabled: !!nurseId,
    refetchInterval: 30000,
    queryFn: async () => {
      // A finished overnight assignment must not hide today's assignment.
      {
        const yd = new Date(today + "T00:00:00Z");
        yd.setUTCDate(yd.getUTCDate() - 1);
        const yesterdayStr = yd.toISOString().slice(0, 10);
        const ydArr = await api.get<Assignment[]>(
          `/shift-assignments?nurse_id=${nurseId}&shift_date=${yesterdayStr}&status=published&limit=1&include_shift_definition=true`,
        );
        const ydAssignment = ydArr[0] ?? null;
        if (ydAssignment && isWorkAssignment(ydAssignment)) {
          const window = ydAssignment.scheduled_shift;
          if (
            window
              ? Date.now() >= Date.parse(window.startsAt) && Date.now() < Date.parse(window.endsAt)
              : isNightShift(ydAssignment.shift) &&
                Date.now() < Date.parse(today + "T08:00:00+01:00")
          )
            return ydAssignment;
        }
      }
      const arr = await api.get<Assignment[]>(
        `/shift-assignments?nurse_id=${nurseId}&shift_date=${today}&status=published&limit=1&include_shift_definition=true`,
      );
      return arr[0] ?? null;
    },
  });

  // Fetch the nurse's facility for geo-fencing. Matron detection uses the system role directly.
  const { data: nurseInfo } = useQuery<{ facility: string | null } | null>({
    queryKey: ["nurse-info", nurseId],
    enabled: !!nurseId,
    queryFn: async () => {
      const arr = await api
        .get<{ facility: string | null }[]>(`/nurses?id=${nurseId}`)
        .catch(() => []);
      return arr[0] ? { facility: arr[0].facility ?? null } : null;
    },
  });
  const nurseFacility = nurseInfo?.facility ?? null;
  // Use system role (auth context) rather than nurses.role so matrons with any job-title spelling
  // (matron, chief_matron, Chief Matron, etc.) are correctly detected.
  const isMatronNurse = activeRole === "chief_matron";

  // Matrons have no auto-generated assignments. Synthesise a Mon–Fri morning shift
  // so they can use the tracker without a published rota entry.
  const matronAssignment = useMemo<Assignment | null>(() => {
    if (!isMatronNurse) return null;
    const dow = new Date().getDay();
    const isWeekend = dow === 0 || dow === 6;
    return {
      id: "",
      shift: isWeekend ? "OFF" : "M",
      shift_date: today,
      ward: null,
      status: "published",
    };
  }, [isMatronNurse, today]);

  // Active shift (may span midnight for night shifts) or the current assignment's completed shift.
  // Anchored to the assignment's shift_date: before 08:00 the assignment may be from yesterday
  // (a night shift still within its 17:00→08:00 window), so we query that date's log so the
  // nurse sees the correct state (active / completed / missed) rather than switching to today.
  const assignmentShiftDate = queryAssignment?.shift_date?.slice(0, 10) ?? today;
  const { data: shiftLog, isLoading: shiftLogLoading } = useQuery<ShiftLog | null>({
    queryKey: ["my-shift-log", nurseId, assignmentShiftDate],
    enabled: !!nurseId,
    queryFn: () =>
      api.get<ShiftLog | null>(
        `/shift-logs/current?nurse_id=${nurseId}&shift_date=${assignmentShiftDate}`,
      ),
    refetchInterval: 30000,
  });

  // Detect if today's assignment is a locum (bank) shift.
  // We fetch shift + ward so we can synthesize a correct assignment even when
  // the shift_assignments row still reads "OFF" (e.g. RLS prevented the update).
  const { data: todayLocum } = useQuery<{
    id: string;
    shift: string;
    ward: string;
    facility: string;
  } | null>({
    queryKey: ["my-locum-today", nurseId, today],
    enabled: !!nurseId,
    refetchInterval: 30000,
    queryFn: async () => {
      const arr = await api
        .get<{ id: string; shift: string; ward: string; facility: string }[]>(
          `/locum/requests?accepted_by_nurse_id=${nurseId}&shift_date=${today}&status=filled&limit=1`,
        )
        .catch(() => []);
      return arr[0] ?? null;
    },
  });

  // Detect if today is a swap coverage shift (nurse is Nurse B in an approved swap request).
  // The reason field encodes: SHIFT_SWITCH|{nurseBId}|{nurseBName}|{shiftA}|{shiftB}|...
  const { data: todaySwap } = useQuery<{
    requestId: string;
    nurseAName: string;
    shiftType: "M" | "N";
    isDirect: boolean;
  } | null>({
    queryKey: ["my-swap-today", nurseId, today],
    enabled: !!nurseId,
    queryFn: async () => {
      const rows = await api
        .get<{ id: string; nurse_name: string; reason: string }[]>(
          `/leave-requests?status=Approved&from_date=${today}&type=Swap&reason_like=${encodeURIComponent(`SHIFT_SWITCH|${nurseId}|`)}&limit=1`,
        )
        .catch(() => []);
      if (!rows.length) return null;
      const row = rows[0];
      const parts = (row.reason ?? "").slice("SHIFT_SWITCH|".length).split("|");
      const shiftA = parts[2] ?? "";
      const isDirect = parts.includes("DIRECT");
      return {
        requestId: row.id,
        nurseAName: row.nurse_name,
        shiftType: (shiftA === "M" ? "M" : "N") as "M" | "N",
        isDirect,
      };
    },
  });

  // GPS fence settings from portal (falls back to hardcoded defaults if not set)
  const { data: gpsSettings } = useQuery<GpsSettings | null>({
    queryKey: ["gps-settings"],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      try {
        const row = await api.get<{ value: GpsSettings }>("/portal-settings/gps_settings");
        return row.value ?? null;
      } catch {
        return null;
      }
    },
  });

  // Current period summary
  const { data: periodHours } = useQuery<PeriodHours | null>({
    queryKey: ["my-period-hours", nurseId],
    enabled: !!nurseId,
    refetchInterval: 60000,
    queryFn: async () => {
      const arr = await api
        .get<PeriodHours[]>(`/nurse-period-hours?nurse_id=${nurseId}&limit=1`)
        .catch(() => []);
      return arr[0] ?? null;
    },
  });

  const { data: livePeriod } = useCurrentRotaPeriod();

  // Running hours this period from shift_logs (live sum)
  const { data: currentPeriodLogs = [] } = useQuery<ShiftLog[]>({
    queryKey: ["my-period-logs", nurseId, livePeriod?.start],
    enabled: !!nurseId && !!livePeriod,
    refetchInterval: 60000,
    queryFn: async () => {
      const { start: periodStart, end: pe } = livePeriod!;
      return api
        .get<ShiftLog[]>(
          `/shift-logs?nurse_id=${nurseId}&is_locum=false&from=${periodStart}&to=${pe}`,
        )
        .catch(() => []);
    },
  });

  const currentPeriodHours = currentPeriodLogs.reduce((s, l) => s + Number(l.hours_logged ?? 0), 0);
  const swapPeriodHours = currentPeriodLogs
    .filter((l) => l.is_swap)
    .reduce((s, l) => s + Number(l.hours_logged ?? 0), 0);
  const leavePeriodHours = currentPeriodLogs
    .filter((l) => l.is_leave)
    .reduce((s, l) => s + Number(l.hours_logged ?? 0), 0);
  const missedPeriodCount = currentPeriodLogs.filter((l) => l.is_missed).length;
  // Overtime is kept apart from the hours above: approved minutes, and minutes awaiting review.
  const approvedOvertimeMinutes = currentPeriodLogs
    .filter((l) => l.overtime_status === "approved")
    .reduce((s, l) => s + Number(l.overtime_approved_minutes ?? 0), 0);
  const pendingOvertimeMinutes = currentPeriodLogs
    .filter((l) => l.overtime_status === "pending")
    .reduce((s, l) => s + Number(l.overtime_minutes ?? 0), 0);

  // ── Auto-end: check every minute whether the shift's expected end has passed ──
  // Only in automatic mode; with manual clock-out staff end the shift themselves.
  useEffect(() => {
    if (shiftEndLoading || manualClockOut) return;
    if (!shiftLog || shiftLog.ended_at || autoEndingRef.current) return;
    const expectedEnd = new Date(shiftLog.expected_end_at);
    if (now < expectedEnd) return;
    autoEndingRef.current = true;
    void endShift(shiftLog, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, shiftEndLoading, manualClockOut]);

  // ── Auto-record missed shift (0 hours) once the shift window has closed ─────
  useEffect(() => {
    // Skip management accounts and matrons (synthetic assignments)
    if (!isStaffAccount) return;
    if (isMatronNurse) return;
    // Wait until the shift log query has settled — never record while still loading.
    if (shiftLogLoading || shiftLog || missedRecordedRef.current || !nurseId) return;

    // Determine the effective shift from locum or published assignment
    const effectiveShift = todayLocum?.shift ?? queryAssignment?.shift ?? null;
    // A claimed locum flips the nurse's own cell, so a configured cell with the
    // same code holds the locum duty's saved timing.
    const savedCell =
      !todayLocum || queryAssignment?.shift === todayLocum.shift ? queryAssignment : null;
    if (!effectiveShift || !(savedCell ? isWorkAssignment(savedCell) : isWorkShift(effectiveShift)))
      return;

    // Schedule is only published when a real query-backed assignment (or locum) exists
    const schedulePublished = !!(todayLocum ?? queryAssignment);
    if (!schedulePublished) return;

    const assignmentDate = queryAssignment?.shift_date?.slice(0, 10) ?? today;
    const endHour = isMorningShift(effectiveShift) ? 17 : 8;
    const endTime = new Date(assignmentDate + "T00:00:00");
    if (isNightShift(effectiveShift)) endTime.setDate(endTime.getDate() + 1);
    endTime.setHours(endHour, 0, 0, 0);
    if (savedCell?.shift_definition_error) return;
    if (savedCell?.scheduled_shift) endTime.setTime(Date.parse(savedCell.scheduled_shift.endsAt));
    if (now < endTime) return;

    missedRecordedRef.current = true;
    const shiftType = normalizeShiftType(effectiveShift);
    const officialStart = new Date(assignmentDate + "T00:00:00");
    officialStart.setHours(shiftType === "M" ? 8 : 17, 0, 0, 0);
    if (savedCell?.scheduled_shift)
      officialStart.setTime(Date.parse(savedCell.scheduled_shift.startsAt));

    void (async () => {
      const periodStart = await fetchRotaPeriod(assignmentDate)
        .then((p) => p.start)
        .catch(() => assignmentDate);
      await api
        .post("/shift-logs", {
          nurse_id: nurseId,
          shift_date: assignmentDate,
          shift_type: shiftType,
          started_at: officialStart.toISOString(),
          ended_at: officialStart.toISOString(),
          expected_end_at: endTime.toISOString(),
          hours_logged: 0,
          period_start: periodStart,
          is_late: false,
          late_minutes: null,
          late_reason: "Missed shift",
          latitude: null,
          longitude: null,
          ip_address: null,
          is_locum: !!todayLocum,
          locum_request_id: todayLocum?.id ?? null,
          is_swap: false,
          swap_note: null,
          is_missed: true,
        })
        .catch(() => {
          missedRecordedRef.current = false;
        });
      qc.invalidateQueries({ queryKey: ["my-shift-log"] });
      qc.invalidateQueries({ queryKey: ["my-period-logs"] });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, shiftLogLoading]);

  // Management accounts (and any account with no roster link — e.g. an
  // office-only custom role) see the all-nurses management view. Anyone
  // linked to a roster record gets the personal tracker, regardless of role.
  if (!isStaffAccount) {
    return <AllNursesShiftView />;
  }

  // Matrons (job role "Matron") have no rota assignments — fall back to synthetic.
  // Locum nurses: if todayLocum exists we override regardless of what shift_assignments says
  // (it may still read "OFF" if the RLS update didn't propagate).
  const locumAssignment: Assignment | null = todayLocum
    ? {
        id: queryAssignment?.id ?? "",
        shift: todayLocum.shift,
        shift_date: today,
        ward: `${todayLocum.ward} · ${todayLocum.facility}`,
        status: "published",
        ...(queryAssignment?.shift === todayLocum.shift
          ? {
              scheduled_shift: queryAssignment.scheduled_shift,
              shift_definition_error: queryAssignment.shift_definition_error,
            }
          : {}),
      }
    : null;
  const assignment = locumAssignment ?? queryAssignment ?? matronAssignment;

  // ── Actions ───────────────────────────────────────────────────────────────

  async function startShift(lateReason?: string, lateMins?: number) {
    if (
      !nurseId ||
      !assignment ||
      !isWorkAssignment(assignment) ||
      assignment.shift_definition_error
    )
      return;
    // Re-entry guard: a slow network double-tap (main button or late-dialog confirm)
    // must not create two shift_log rows for the same shift.
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);

    try {
      // MWC records as M, NC records as N in shift_logs (DB only stores M/N).
      const shiftType = normalizeShiftType(assignment.shift);
      const actualNow = new Date();
      // Clamp to the official start (8:00 / 17:00) so nurses who arrive during
      // the 15-minute early window don't accumulate hours before the shift begins.
      const officialStart = new Date();
      officialStart.setHours(shiftType === "M" ? 8 : 17, 0, 0, 0);
      if (assignment.scheduled_shift)
        officialStart.setTime(Date.parse(assignment.scheduled_shift.startsAt));
      const startedAt = actualNow < officialStart ? officialStart : actualNow;
      const expectedEnd = assignment.scheduled_shift
        ? new Date(assignment.scheduled_shift.endsAt)
        : calcExpectedEnd(shiftType, startedAt);
      const geo = pendingGeoRef.current;
      pendingGeoRef.current = null;

      // Find the period start
      const periodStart = (await fetchRotaPeriod(assignment.shift_date)).start;

      const recordedLate = (lateMins ?? 0) > 0;

      await api.post("/shift-logs", {
        nurse_id: nurseId,
        shift_date: assignment.shift_date.slice(0, 10),
        shift_type: shiftType,
        started_at: startedAt.toISOString(),
        expected_end_at: expectedEnd.toISOString(),
        period_start: periodStart,
        is_late: recordedLate,
        late_minutes: recordedLate ? lateMins : null,
        late_reason: lateReason?.trim() || null,
        latitude: geo?.lat ?? null,
        longitude: geo?.lng ?? null,
        ip_address: geo?.ip ?? null,
        is_locum: !!todayLocum,
        locum_request_id: todayLocum?.id ?? null,
        is_swap: !!todaySwap && !todaySwap.isDirect,
        swap_note:
          todaySwap && !todaySwap.isDirect
            ? `Swap coverage for ${todaySwap.nurseAName} – ${shiftTypeLabel(todaySwap.shiftType)} shift`
            : null,
      });

      void logAudit(
        "Started shift",
        `${fullName ?? "Nurse"} — ${assignment.scheduled_shift?.name ?? shiftTypeLabel(shiftType)} shift on ${fmtDate(assignment.shift_date)}${recordedLate ? ` (${lateMins}m late)` : ""}`,
      );

      setLateDialog({ open: false, reason: "", capturedMinutes: 0 });
      toast.success(
        recordedLate
          ? `Shift started — ${lateMins}m late. Reason recorded.`
          : "Shift started — clock is running",
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to start shift");
      return;
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
    qc.invalidateQueries({ queryKey: ["my-shift-log"] });
    qc.invalidateQueries({ queryKey: ["my-period-logs"] });
  }

  async function handleStartClick() {
    setGeoError(null);
    setGeoChecking(true);
    // Locum shifts, and duties switched to another location, are geo-verified
    // against where they are worked, not the nurse's home facility.
    const facilityToCheck = todayLocum?.facility ?? queryAssignment?.work_facility ?? nurseFacility;
    try {
      const geo = await verifyLocationAndCaptureIp(facilityToCheck, gpsSettings);
      pendingGeoRef.current = geo;
      if (isLate) {
        setLateDialog({ open: true, reason: "", capturedMinutes: minutesSinceStart });
      } else {
        void startShift();
      }
    } catch (err) {
      setGeoError(err instanceof Error ? err.message : "Could not verify your location.");
    } finally {
      setGeoChecking(false);
    }
  }

  // End / Clock Out. With manual clock-out, a clock-out past the grace period
  // after the scheduled end first asks for a reason.
  function handleEndClick(log: ShiftLog) {
    if (
      manualClockOut &&
      minutesPastEnd(log.expected_end_at, new Date()) > shiftEnd.late_grace_minutes
    )
      return setLateClockOut({ open: true, reason: "" });
    void endShift(log);
  }

  async function endShift(log: ShiftLog, isAuto = false, lateReason?: string) {
    if (ending) return;
    const endedAt = isAuto ? new Date(log.expected_end_at) : new Date();
    let hours = hoursLogged(log.started_at, endedAt.toISOString());
    let creditedByServer = false;
    let overtimeMinutes = 0;

    setEnding(true);
    try {
      const saved = await api.patch<{
        hours_logged: number;
        hours_credited_by_server?: boolean;
        overtime_minutes?: number | null;
      }>(`/shift-logs/${log.id}`, {
        ended_at: endedAt.toISOString(),
        hours_logged: hours,
        ...(lateReason?.trim() ? { late_clock_out_reason: lateReason.trim() } : {}),
      });
      hours = Number(saved.hours_logged);
      creditedByServer = !!saved.hours_credited_by_server;
      overtimeMinutes = Number(saved.overtime_minutes ?? 0);
    } catch (e) {
      // The server found the clock-out late (e.g. the page's clock was behind).
      if (e instanceof ApiError && e.code === "late_clock_out_reason_required") {
        setLateClockOut({ open: true, reason: lateReason ?? "" });
        return toast.error("Please give a reason for clocking out after the scheduled end.");
      }
      return toast.error(e instanceof Error ? e.message : "Failed to end shift");
    } finally {
      setEnding(false);
    }
    setLateClockOut({ open: false, reason: "" });

    // Locum and swap-coverage hours are tracked separately — do not add to the nurse's regular monthly total.
    if (nurseId && !log.is_locum && !log.is_swap && !creditedByServer)
      await api
        .post("/rpc/increment-nurse-hours", { p_nurse_id: nurseId, p_hours: hours })
        .catch(() => {});

    if (!isAuto) {
      toast.success(
        `Shift ended — ${fmtHours(hours)} logged${
          overtimeMinutes ? ` · ${fmtMinutes(overtimeMinutes)} overtime sent for review` : ""
        }`,
      );
      void logAudit(
        overtimeMinutes ? "Clocked out late" : "Ended shift",
        `${fullName ?? "Nurse"} — ${shiftTypeLabel(log.shift_type)} shift on ${fmtDate(log.shift_date)} (${fmtHours(hours)}${
          overtimeMinutes ? `, ${fmtMinutes(overtimeMinutes)} overtime: ${lateReason?.trim()}` : ""
        })`,
      );
    }
    qc.invalidateQueries({ queryKey: ["my-shift-log"] });
    qc.invalidateQueries({ queryKey: ["my-period-logs"] });
    qc.invalidateQueries({ queryKey: ["nurses"] });
  }

  // ── Timing: when this shift is allowed to start ───────────────────────────

  // The official start time for the nurse's shift.
  // M / MWC → 08:00 on shift_date; N / NC → 17:00 on shift_date.
  // Anchored to assignment.shift_date so night shifts that span midnight
  // (e.g. assigned July 11 but viewed on July 12 at 02:00) compute correctly.
  const shiftStartTime = (() => {
    if (!assignment || !isWorkAssignment(assignment) || assignment.shift_definition_error)
      return null;
    if (assignment.scheduled_shift) return new Date(assignment.scheduled_shift.startsAt);
    const t = new Date(assignment.shift_date.slice(0, 10) + "T00:00:00");
    t.setHours(isMorningShift(assignment.shift) ? 8 : 17, 0, 0, 0);
    return t;
  })();

  // The official end time (used to detect a missed shift).
  // M / MWC → 17:00 on shift_date; N / NC → 08:00 on shift_date + 1 day.
  const shiftEndTime = (() => {
    if (!assignment || !isWorkAssignment(assignment) || assignment.shift_definition_error)
      return null;
    if (assignment.scheduled_shift) return new Date(assignment.scheduled_shift.endsAt);
    const t = new Date(assignment.shift_date.slice(0, 10) + "T00:00:00");
    if (isNightShift(assignment.shift)) t.setDate(t.getDate() + 1);
    t.setHours(isNightShift(assignment.shift) ? 8 : 17, 0, 0, 0);
    return t;
  })();

  // Minutes elapsed since the scheduled start (negative = before official start).
  const minutesSinceStart = shiftStartTime
    ? Math.floor((now.getTime() - shiftStartTime.getTime()) / 60000)
    : -Infinity;

  // Button is visible from 15 minutes before official start.
  const canStartShift = minutesSinceStart >= -15;
  // Late = any moment after the official start — except for Leave-mode
  // switch coverage (todaySwap && !todaySwap.isDirect), where the nurse is
  // stepping in for someone's sick/emergency leave and was only just
  // approved to; "lateness" against the original 08:00/17:00 start doesn't
  // apply to them, and their hours are correctly captured starting from
  // whenever they actually click Start regardless of this flag. A Direct
  // Switch is a pre-arranged trade, not an emergency mid-shift handoff, so
  // the normal late flag/reason capture still applies to it.
  const isLate = (!todaySwap || todaySwap.isDirect) && minutesSinceStart > 0;

  // ── Derived state ─────────────────────────────────────────────────────────

  // Check published status directly from the DB-backed sources — never the matron fallback,
  // which has status:"published" hardcoded and would otherwise bypass the published gate.
  const isSchedulePublished = !!(locumAssignment ?? queryAssignment);
  const hasShiftToday = !!(assignment && isWorkAssignment(assignment));
  const isActive = shiftLog && !shiftLog.ended_at;
  const isEnded = shiftLog && !!shiftLog.ended_at;
  // Shift window closed without a log being started → missed.
  // Guard against the loading state: never show missed while shiftLog is still fetching.
  const isShiftMissed =
    !shiftLogLoading &&
    !shiftLog &&
    hasShiftToday &&
    isSchedulePublished &&
    !!shiftEndTime &&
    now >= shiftEndTime;
  const isMissedLog = !!shiftLog && shiftLog.is_missed;
  const elapsed = isActive
    ? fmtDuration(Math.max(0, now.getTime() - new Date(shiftLog.started_at).getTime()))
    : null;
  // Manual clock-out: how long the open shift has run past its scheduled end.
  const pastEndMinutes = isActive ? minutesPastEnd(shiftLog.expected_end_at, now) : 0;
  const pastScheduledEnd = isActive && now.getTime() >= Date.parse(shiftLog.expected_end_at);

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <PageHeader
        title="My Shift"
        subtitle={fullName ? `Tracking for ${fullName}` : "Shift time tracker"}
      />

      {/* Today's shift card */}
      <div className="bg-card border rounded-xl p-6 shadow-soft">
        <div className="flex items-start justify-between gap-4 mb-5">
          <div>
            <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">
              Today ·{" "}
              {new Date().toLocaleDateString("en-GB", {
                weekday: "long",
                day: "numeric",
                month: "long",
              })}
            </p>
            {hasShiftToday ? (
              <p className="text-2xl font-bold mt-1">
                {assignment.shift_definition_error
                  ? "Shift definition needs review"
                  : (assignment.scheduled_shift?.name ?? shiftLabel(assignment.shift))}
                <span className="mt-1 block text-sm font-normal text-muted-foreground sm:ml-2 sm:mt-0 sm:inline">
                  {assignment.shift_definition_error
                    ? "Contact your administrator"
                    : assignment.scheduled_shift
                      ? assignmentTimeLabel(assignment.scheduled_shift)
                      : shiftTimeLabel(assignment.shift)}
                </span>
                {todayLocum && (
                  <span className="ml-2 inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full bg-violet-100 text-violet-700 border border-violet-200">
                    Bank Shift (Locum)
                  </span>
                )}
                {todaySwap && (
                  <span className="ml-2 inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full bg-sky-100 text-sky-700 border border-sky-200">
                    <ArrowLeftRight className="h-3 w-3" /> Swap Coverage
                  </span>
                )}
              </p>
            ) : (
              <p className="text-2xl font-bold mt-1 text-muted-foreground">
                {assignment
                  ? assignment.shift === "LEAVE"
                    ? "On Leave"
                    : "Day Off"
                  : "No assignment"}
              </p>
            )}
            {assignment?.ward && (
              <p className="text-sm text-muted-foreground mt-0.5">Ward: {assignment.ward}</p>
            )}
          </div>

          {/* Status badge */}
          {isActive && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-100 text-emerald-700 text-xs font-semibold border border-emerald-200">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
              Active
            </span>
          )}
          {isEnded && !isMissedLog && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-muted text-muted-foreground text-xs font-semibold border">
              <CheckCircle2 className="h-3 w-3" />
              Completed
            </span>
          )}
          {(isShiftMissed || isMissedLog) && !isActive && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-50 text-red-600 text-xs font-semibold border border-red-200">
              <AlertTriangle className="h-3 w-3" />
              Missed
            </span>
          )}
        </div>

        {/* Active shift info */}
        {isActive && (
          <>
            {shiftLog.shift_date.slice(0, 10) !== (assignment?.shift_date ?? "").slice(0, 10) && (
              <p className="mb-2 text-xs font-medium text-muted-foreground">
                Still clocked in to your {shiftTypeLabel(shiftLog.shift_type)} shift of{" "}
                {fmtDate(shiftLog.shift_date)}
              </p>
            )}
            <div className="grid grid-cols-3 gap-3 mb-3">
              <div className="rounded-lg border bg-muted/30 px-3 py-2.5 text-center">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Started</p>
                <p className="font-semibold mt-0.5">{fmtTime(shiftLog.started_at)}</p>
              </div>
              <div className="rounded-lg border bg-emerald-50 border-emerald-200 px-3 py-2.5 text-center">
                <p className="text-[10px] uppercase tracking-wide text-emerald-600">Elapsed</p>
                <p className="font-semibold text-emerald-700 mt-0.5">{elapsed}</p>
              </div>
              <div className="rounded-lg border bg-muted/30 px-3 py-2.5 text-center">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Ends at</p>
                <p className="font-semibold mt-0.5">{fmtTime(shiftLog.expected_end_at)}</p>
              </div>
            </div>
            {shiftLog.is_late && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 mb-3 text-sm">
                <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
                <div>
                  <span className="font-semibold text-amber-800">
                    Late start · {shiftLog.late_minutes}m after scheduled time
                  </span>
                  {shiftLog.late_reason && (
                    <p className="text-amber-700 text-xs mt-0.5">{shiftLog.late_reason}</p>
                  )}
                </div>
              </div>
            )}
            {manualClockOut && pastScheduledEnd && (
              <div className="flex items-start gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2.5 mb-3 text-sm dark:border-sky-900 dark:bg-sky-950/30">
                <Clock className="h-4 w-4 text-sky-600 mt-0.5 shrink-0" />
                <div className="text-sky-900 dark:text-sky-200">
                  <p className="font-semibold">
                    {pastEndMinutes > 0
                      ? `Past the scheduled end by ${fmtMinutes(pastEndMinutes)}`
                      : "Your shift has reached its scheduled end"}
                  </p>
                  <p className="text-xs mt-0.5">
                    Clock out when you finish.
                    {shiftEnd.late_grace_minutes > 0
                      ? ` After ${fmtMinutes(shiftEnd.late_grace_minutes)} past the end you'll be asked why,`
                      : " You'll be asked why,"}{" "}
                    and the extra time goes for overtime review.
                  </p>
                </div>
              </div>
            )}
          </>
        )}

        {/* Missed shift notice (log recorded but 0 hours) */}
        {isMissedLog && (
          <div className="flex items-start gap-2 rounded-lg border border-red-100 bg-red-50 px-3 py-2.5 mb-3 text-sm">
            <AlertTriangle className="h-4 w-4 text-red-500 mt-0.5 shrink-0" />
            <p className="text-red-700">
              Missed shift — this shift was not started before the scheduled end time. No hours have
              been logged for this shift.
            </p>
          </div>
        )}

        {/* Completed shift info */}
        {isEnded && !isMissedLog && (
          <>
            <div className="grid grid-cols-3 gap-3 mb-3">
              <div className="rounded-lg border bg-muted/30 px-3 py-2.5 text-center">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Started</p>
                <p className="font-semibold mt-0.5">{fmtTime(shiftLog.started_at)}</p>
              </div>
              <div className="rounded-lg border bg-muted/30 px-3 py-2.5 text-center">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Ended</p>
                <p className="font-semibold mt-0.5">{fmtTime(shiftLog.ended_at!)}</p>
              </div>
              <div className="rounded-lg border bg-primary/5 border-primary/20 px-3 py-2.5 text-center">
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Hours</p>
                <p className="font-semibold text-primary mt-0.5">
                  {shiftLog.hours_logged != null ? fmtHours(Number(shiftLog.hours_logged)) : "—"}
                </p>
              </div>
            </div>
            {shiftLog.overtime_minutes ? (
              <div className="flex items-start gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2.5 mb-3 text-sm dark:border-sky-900 dark:bg-sky-950/30">
                <Timer className="h-4 w-4 text-sky-600 mt-0.5 shrink-0" />
                <div className="text-sky-900 dark:text-sky-200">
                  <p className="font-semibold">
                    Clocked out at {fmtTime(shiftLog.actual_ended_at ?? shiftLog.ended_at!)} ·{" "}
                    {fmtMinutes(shiftLog.overtime_minutes)} overtime{" "}
                    {shiftLog.overtime_status === "approved"
                      ? `approved (${fmtMinutes(shiftLog.overtime_approved_minutes ?? shiftLog.overtime_minutes)})`
                      : shiftLog.overtime_status === "rejected"
                        ? "not approved"
                        : "awaiting review"}
                  </p>
                  {shiftLog.late_clock_out_reason && (
                    <p className="text-xs mt-0.5">{shiftLog.late_clock_out_reason}</p>
                  )}
                </div>
              </div>
            ) : null}
            {shiftLog.is_late && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 mb-3 text-sm">
                <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
                <div>
                  <span className="font-semibold text-amber-800">
                    Late start · {shiftLog.late_minutes}m after scheduled time
                  </span>
                  {shiftLog.late_reason && (
                    <p className="text-amber-700 text-xs mt-0.5">{shiftLog.late_reason}</p>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {/* Missed shift — window closed before shift was started (log recording in progress) */}
        {isShiftMissed && !isMissedLog && (
          <div className="flex items-start gap-2 rounded-lg border border-red-100 bg-red-50 px-3 py-2.5 text-sm">
            <AlertTriangle className="h-4 w-4 text-red-500 mt-0.5 shrink-0" />
            <p className="text-red-700">
              Missed shift — this shift was not started before the scheduled end time. No hours have
              been logged for this shift.
            </p>
          </div>
        )}

        {/* Action buttons */}
        {/* An open shift can always be ended, also after its scheduled end. */}
        {(isActive || (hasShiftToday && !isEnded && !isShiftMissed)) && (
          <div className="space-y-3">
            {/* Late clock-out reason (manual clock-out, past the scheduled end) */}
            {isActive && lateClockOut.open && (
              <div className="rounded-lg border border-sky-200 bg-sky-50 p-4 space-y-3 dark:border-sky-900 dark:bg-sky-950/30">
                <div className="flex items-start gap-2">
                  <Clock className="h-4 w-4 text-sky-600 mt-0.5 shrink-0" />
                  <div>
                    <p className="text-sm font-semibold text-sky-900 dark:text-sky-200">
                      Clocking out {fmtMinutes(pastEndMinutes)} after the scheduled end (
                      {fmtTime(shiftLog.expected_end_at)})
                    </p>
                    <p className="text-xs text-sky-800 dark:text-sky-300 mt-0.5">
                      Say why you stayed late. Your hours are credited to the scheduled end; the
                      extra time goes to your manager for overtime approval.
                    </p>
                  </div>
                </div>
                <textarea
                  value={lateClockOut.reason}
                  onChange={(e) => setLateClockOut((d) => ({ ...d, reason: e.target.value }))}
                  placeholder="e.g. Patient emergency, handover overran, waiting for relief staff…"
                  maxLength={500}
                  className="w-full rounded-md border border-sky-200 bg-white px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-background"
                  rows={2}
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void endShift(shiftLog, false, lateClockOut.reason)}
                    disabled={!lateClockOut.reason.trim() || ending}
                    className="flex-1 h-9 rounded-md bg-sky-600 text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5 hover:bg-sky-700 disabled:opacity-50 disabled:cursor-not-allowed transition"
                  >
                    <StopCircle className="h-4 w-4" />{" "}
                    {ending ? "Clocking out…" : "Confirm & Clock Out"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setLateClockOut({ open: false, reason: "" })}
                    className="px-4 h-9 rounded-md border text-sm font-medium hover:bg-muted transition"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* Late reason prompt — shown when nurse is overdue and clicks Start */}
            {lateDialog.open && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 space-y-3">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
                  <div>
                    <p className="text-sm font-semibold text-amber-800">
                      Late start — {lateDialog.capturedMinutes} minutes past scheduled time
                    </p>
                    <p className="text-xs text-amber-700 mt-0.5">
                      A reason is required before the shift can be started.
                    </p>
                  </div>
                </div>
                <textarea
                  value={lateDialog.reason}
                  onChange={(e) => setLateDialog((d) => ({ ...d, reason: e.target.value }))}
                  placeholder="e.g. Traffic delay, ward handover overran, personal emergency…"
                  className="w-full rounded-md border border-amber-200 bg-white px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-amber-400"
                  rows={2}
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void startShift(lateDialog.reason, lateDialog.capturedMinutes)}
                    disabled={!lateDialog.reason.trim() || starting}
                    className="flex-1 h-9 rounded-md bg-amber-600 text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5 hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed transition"
                  >
                    <PlayCircle className="h-4 w-4" />{" "}
                    {starting ? "Starting…" : "Confirm & Start Shift"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      pendingGeoRef.current = null;
                      setLateDialog({ open: false, reason: "", capturedMinutes: 0 });
                    }}
                    className="px-4 h-9 rounded-md border text-sm font-medium hover:bg-muted transition"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* Unpublished schedule warning */}
            {!shiftLog && !isSchedulePublished && (
              <div className="flex items-start gap-2 rounded-lg border border-muted bg-muted/40 px-3 py-2.5 text-sm">
                <Lock className="h-4 w-4 text-muted-foreground mt-0.5 shrink-0" />
                <p className="text-muted-foreground">
                  The rota schedule has not been published yet.
                </p>
              </div>
            )}

            <div className="flex gap-3">
              {!shiftLog && !lateDialog.open && (
                <button
                  type="button"
                  disabled={!canStartShift || !isSchedulePublished || geoChecking || starting}
                  onClick={() => void handleStartClick()}
                  className={cn(
                    "flex-1 h-11 rounded-lg text-sm font-semibold inline-flex items-center justify-center gap-2 transition",
                    canStartShift && isSchedulePublished && !geoChecking && !starting
                      ? "bg-emerald-600 text-white hover:bg-emerald-700"
                      : "bg-muted text-muted-foreground cursor-not-allowed",
                  )}
                >
                  {geoChecking ? (
                    <>
                      <MapPin className="h-5 w-5 animate-pulse" />
                      Checking location…
                    </>
                  ) : starting ? (
                    <>
                      <PlayCircle className="h-5 w-5 animate-pulse" />
                      Starting shift…
                    </>
                  ) : (
                    <>
                      <PlayCircle className="h-5 w-5" />
                      {!isSchedulePublished
                        ? "Schedule Not Published"
                        : canStartShift
                          ? "Start Shift"
                          : shiftStartTime
                            ? `Shift begins at ${fmtHHMM(shiftStartTime)}`
                            : "Start Shift"}
                    </>
                  )}
                </button>
              )}
              {isActive && !lateClockOut.open && (
                <button
                  type="button"
                  disabled={ending}
                  onClick={() => handleEndClick(shiftLog)}
                  className={cn(
                    "flex-1 h-11 rounded-lg text-sm font-semibold inline-flex items-center justify-center gap-2 transition disabled:opacity-50",
                    pastScheduledEnd
                      ? "bg-sky-600 text-white hover:bg-sky-700"
                      : "border border-destructive/40 text-destructive hover:bg-destructive/5",
                  )}
                >
                  <StopCircle className="h-5 w-5" />{" "}
                  {ending ? "Ending…" : pastScheduledEnd ? "Clock Out" : "End Shift Early"}
                </button>
              )}
            </div>

            {/* Geo-fence error */}
            {geoError && (
              <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm">
                <MapPin className="h-4 w-4 text-destructive mt-0.5 shrink-0" />
                <div>
                  <p className="font-semibold text-destructive">Location check failed</p>
                  <p className="text-destructive/80 text-xs mt-0.5">{geoError}</p>
                </div>
              </div>
            )}

            {/* Help text when button is time-locked */}
            {!shiftLog && isSchedulePublished && !canStartShift && shiftStartTime && (
              <p className="text-xs text-center text-muted-foreground">
                The button unlocks at {fmtHHMM(shiftStartTime)} when your shift begins.
              </p>
            )}
          </div>
        )}

        {!hasShiftToday && !assignment && (
          <p className="text-sm text-muted-foreground text-center py-2">
            No shift assignment found for today.
          </p>
        )}
      </div>

      {/* Period summary */}
      <div className="grid grid-cols-2 gap-4">
        <div className="bg-card border rounded-xl p-5 shadow-soft">
          <div className="flex items-center gap-2 mb-2 text-muted-foreground">
            <Timer className="h-4 w-4" />
            <p className="text-xs uppercase tracking-wide font-medium">Hours this period</p>
          </div>
          <p className="text-3xl font-bold">{fmtHours(currentPeriodHours - swapPeriodHours)}</p>
          <p className="text-xs text-muted-foreground mt-1">
            {currentPeriodLogs.filter((l) => l.ended_at && !l.is_swap && !l.is_missed).length}{" "}
            shifts completed
            {missedPeriodCount > 0 && ` · ${missedPeriodCount} missed`}
          </p>
          {(swapPeriodHours > 0 ||
            leavePeriodHours > 0 ||
            approvedOvertimeMinutes > 0 ||
            pendingOvertimeMinutes > 0) && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {swapPeriodHours > 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-sky-700 bg-sky-50 border border-sky-200 px-1.5 py-0.5 rounded-full">
                  <ArrowLeftRight className="h-2.5 w-2.5" />
                  {fmtHours(swapPeriodHours)} additional
                </span>
              )}
              {leavePeriodHours > 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full">
                  {fmtHours(leavePeriodHours)} leave
                </span>
              )}
              {approvedOvertimeMinutes > 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-violet-700 bg-violet-50 border border-violet-200 px-1.5 py-0.5 rounded-full">
                  {fmtMinutes(approvedOvertimeMinutes)} overtime approved
                </span>
              )}
              {pendingOvertimeMinutes > 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-full">
                  {fmtMinutes(pendingOvertimeMinutes)} overtime awaiting review
                </span>
              )}
            </div>
          )}
        </div>
        <div className="bg-card border rounded-xl p-5 shadow-soft">
          <div className="flex items-center gap-2 mb-2 text-muted-foreground">
            <CalendarDays className="h-4 w-4" />
            <p className="text-xs uppercase tracking-wide font-medium">Last period</p>
          </div>
          {periodHours ? (
            <>
              <p className="text-3xl font-bold">{fmtHours(Number(periodHours.total_hours))}</p>
              <p className="text-xs text-muted-foreground mt-1">
                {periodHours.total_shifts} shifts · {fmtDate(periodHours.period_start)} →{" "}
                {fmtDate(periodHours.period_end)}
              </p>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">No saved period yet</p>
          )}
        </div>
      </div>

      {/* Recent shift history */}
      <ShiftHistory logs={currentPeriodLogs} />
    </div>
  );
}

const HISTORY_PAGE = 5;

function ShiftHistory({ logs }: { logs: ShiftLog[] }) {
  const visible = logs.slice(0, HISTORY_PAGE);

  return (
    <div className="bg-card border rounded-xl shadow-soft overflow-hidden">
      <div className="px-5 py-4 border-b flex items-center justify-between">
        <h2 className="font-semibold text-sm">Shift history — current period</h2>
        <span className="text-xs text-muted-foreground">{logs.length} shifts</span>
      </div>
      {logs.length === 0 ? (
        <p className="px-5 py-6 text-center text-sm text-muted-foreground">
          No shifts logged this period yet.
        </p>
      ) : (
        <div className="divide-y">
          {visible.map((log) => (
            <div key={log.id} className="px-5 py-3 flex items-center justify-between text-sm">
              <div className="flex items-center gap-3">
                <span
                  className={cn(
                    "h-7 w-7 rounded-full grid place-items-center text-xs font-bold",
                    log.shift_type === "M"
                      ? "bg-amber-100 text-amber-700"
                      : "bg-indigo-100 text-indigo-700",
                  )}
                >
                  {log.shift_type}
                </span>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-medium">{fmtDate(log.shift_date)}</p>
                    {log.is_leave && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 bg-emerald-100 border border-emerald-200 px-1.5 py-0.5 rounded-full">
                        Leave (credited)
                      </span>
                    )}
                    {log.is_swap && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-sky-700 bg-sky-100 border border-sky-200 px-1.5 py-0.5 rounded-full">
                        <ArrowLeftRight className="h-2.5 w-2.5" /> Additional Shift
                      </span>
                    )}
                    {log.late_reason === "Missed shift" ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-red-600 bg-red-50 border border-red-200 px-1.5 py-0.5 rounded-full">
                        <AlertTriangle className="h-2.5 w-2.5" />
                        Missed
                      </span>
                    ) : log.is_late ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-700 bg-amber-100 border border-amber-200 px-1.5 py-0.5 rounded-full">
                        <AlertTriangle className="h-2.5 w-2.5" />
                        {log.late_minutes}m late
                      </span>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {log.late_reason === "Missed shift"
                      ? "Not started"
                      : `${fmtTime(log.started_at)} → ${log.ended_at ? fmtTime(log.ended_at) : "in progress"}`}
                  </p>
                  {log.is_swap && log.swap_note && (
                    <p className="text-xs text-sky-700 mt-0.5 italic">{log.swap_note}</p>
                  )}
                  {log.is_late && log.late_reason && log.late_reason !== "Missed shift" && (
                    <p className="text-xs text-amber-700 mt-0.5 italic">{log.late_reason}</p>
                  )}
                </div>
              </div>
              <div className="text-right">
                {log.late_reason === "Missed shift" ? (
                  <span className="text-red-500 text-xs font-medium">0h logged</span>
                ) : log.hours_logged != null ? (
                  <span className="font-semibold">{fmtHours(Number(log.hours_logged))}</span>
                ) : (
                  <span className="text-emerald-600 text-xs font-medium flex items-center gap-1">
                    <Clock className="h-3 w-3" /> Running
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      <Link
        to="/shift-history"
        className="flex items-center justify-center gap-1 w-full text-sm font-semibold text-primary hover:bg-primary/5 py-3 border-t transition-colors"
      >
        View all history{logs.length > HISTORY_PAGE ? ` (${logs.length - HISTORY_PAGE} more)` : ""}
        <ChevronRight className="h-4 w-4" />
      </Link>
    </div>
  );
}

// ── All-nurses shift hours view (admin / management roles) ────────────────────

type NurseRow = {
  id: string;
  name: string;
  role: string;
  ward: string | null;
  facility: string | null;
  target_hours: number;
};
type AllShiftLog = {
  id: string;
  nurse_id: string;
  hours_logged: number | null;
  shift_date: string;
  shift_type: string;
  started_at: string;
  ended_at: string | null;
  expected_end_at: string;
  is_late: boolean;
  late_minutes: number | null;
  is_locum: boolean;
  is_swap: boolean;
};

type EndModal = {
  nurseId: string;
  nurseName: string;
  logId: string;
  startedAt: string;
  expectedEnd: string;
  isLocum: boolean;
  isSwap: boolean;
};

type StatusFilter = "all" | "active" | "inactive";

function AllNursesShiftView() {
  const [search, setSearch] = useState("");
  const [facilityFilter, setFacilityFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [endModal, setEndModal] = useState<EndModal | null>(null);
  const [endTimeInput, setEndTimeInput] = useState("");
  const [endReason, setEndReason] = useState("");
  const [saving, setSaving] = useState(false);
  const qc = useQueryClient();
  const { settings: shiftEnd } = useShiftEndSettings();

  const { data: nurses = [] } = useQuery<NurseRow[]>({
    queryKey: ["nurses"],
    queryFn: () => api.get<NurseRow[]>("/nurses"),
  });

  const { data: livePeriod } = useCurrentRotaPeriod();
  const currentPeriodStart = livePeriod?.start;

  const { data: logs = [] } = useQuery<AllShiftLog[]>({
    queryKey: ["all-shift-logs-current", currentPeriodStart],
    enabled: !!livePeriod,
    refetchInterval: 60000,
    queryFn: async () => {
      const [periodLogs, activeLogs] = await Promise.all([
        api.get<AllShiftLog[]>(`/shift-logs?from=${livePeriod!.start}&to=${livePeriod!.end}`),
        api.get<AllShiftLog[]>("/shift-logs?ended_at_null=true"),
      ]);
      // Keep the previous period's final night shift visible until it ends.
      return [...new Map([...periodLogs, ...activeLogs].map((log) => [log.id, log])).values()];
    },
  });

  // Build per-nurse totals
  const hoursMap = new Map<string, number>();
  const shiftsMap = new Map<string, number>();
  const activeMap = new Map<
    string,
    { logId: string; startedAt: string; expectedEnd: string; isLocum: boolean; isSwap: boolean }
  >();
  const lateMap = new Map<string, number>();
  for (const l of logs) {
    if (l.hours_logged != null) {
      // Locum/swap hours are tracked separately and never credited to the nurse's regular
      // period total (see increment-nurse-hours calls below) — exclude them here too so this
      // column matches what's actually on the nurse's record instead of over-counting.
      if (!l.is_locum && !l.is_swap) {
        hoursMap.set(l.nurse_id, (hoursMap.get(l.nurse_id) ?? 0) + Number(l.hours_logged));
        shiftsMap.set(l.nurse_id, (shiftsMap.get(l.nurse_id) ?? 0) + 1);
      }
    } else if (!l.ended_at) {
      activeMap.set(l.nurse_id, {
        logId: l.id,
        startedAt: l.started_at,
        expectedEnd: l.expected_end_at,
        isLocum: l.is_locum,
        isSwap: l.is_swap,
      });
    }
    if (l.is_late && l.shift_date.slice(0, 10) >= currentPeriodStart!) {
      lateMap.set(l.nurse_id, (lateMap.get(l.nurse_id) ?? 0) + 1);
    }
  }

  // Total hours each nurse is rostered for in the current period, computed from her
  // own published shift_assignments, using the same calendar period as live totals.
  const { data: periodAssignments = [] } = useQuery<
    (AssignmentDefinition & { nurse_id: string })[]
  >({
    queryKey: ["all-period-assignments", currentPeriodStart],
    enabled: !!livePeriod,
    queryFn: async () => {
      const periodStart = livePeriod!.start;
      const periodEnd = livePeriod!.end;
      return api
        .get<(AssignmentDefinition & { nurse_id: string })[]>(
          `/shift-assignments?from=${periodStart}&to=${periodEnd}&status=published&include_shift_definition=true`,
        )
        .catch(() => []);
    },
  });

  const scheduledHoursMap = new Map<string, number>();
  const unknownScheduledHours = new Set<string>();
  for (const a of periodAssignments) {
    const h = assignmentScheduledHours(a);
    if (h === null) unknownScheduledHours.add(a.nurse_id);
    else scheduledHoursMap.set(a.nurse_id, (scheduledHoursMap.get(a.nurse_id) ?? 0) + h);
  }

  function openEndModal(nurseId: string, nurseName: string) {
    const active = activeMap.get(nurseId);
    if (!active) return;
    // Default end time to now, formatted for datetime-local input
    const now = new Date();
    const local = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}T${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    setEndTimeInput(local);
    setEndReason("");
    setEndModal({
      nurseId,
      nurseName,
      logId: active.logId,
      startedAt: active.startedAt,
      expectedEnd: active.expectedEnd,
      isLocum: active.isLocum,
      isSwap: active.isSwap,
    });
  }

  async function confirmAdminEndShift() {
    if (!endModal || !endTimeInput) return;
    setSaving(true);
    try {
      const endedAt = new Date(endTimeInput);
      const startedAt = new Date(endModal.startedAt);
      if (endedAt <= startedAt) {
        toast.error("End time must be after shift start time");
        return;
      }
      let hours = Math.round(((endedAt.getTime() - startedAt.getTime()) / 3600000) * 100) / 100;
      const saved = await api.patch<{ hours_logged: number; hours_credited_by_server?: boolean }>(
        `/shift-logs/${endModal.logId}`,
        {
          ended_at: endedAt.toISOString(),
          hours_logged: hours,
          ...(endReason.trim() ? { late_clock_out_reason: endReason.trim() } : {}),
        },
      );
      hours = Number(saved.hours_logged);
      if (!endModal.isLocum && !endModal.isSwap && hours > 0 && !saved.hours_credited_by_server) {
        await api
          .post("/rpc/increment-nurse-hours", { p_nurse_id: endModal.nurseId, p_hours: hours })
          .catch(() => {});
      }
      void logAudit(
        "Ended shift (admin)",
        `${endModal.nurseName} — shift ended by admin (${fmtHours(hours)})`,
      );
      toast.success("Shift ended and hours recorded");
      qc.invalidateQueries({ queryKey: ["all-shift-logs-current"] });
      qc.invalidateQueries({ queryKey: ["nurses"] });
      setEndModal(null);
    } catch {
      toast.error("Failed to end shift");
    } finally {
      setSaving(false);
    }
  }

  const filtered = nurses.filter((n) => {
    if (facilityFilter && n.facility !== facilityFilter) return false;
    const isActive = activeMap.has(n.id);
    if (statusFilter === "active" && !isActive) return false;
    if (statusFilter === "inactive" && isActive) return false;
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      n.name.toLowerCase().includes(q) ||
      (n.ward ?? "").toLowerCase().includes(q) ||
      (n.facility ?? "").toLowerCase().includes(q)
    );
  });

  const totalHours = [...hoursMap.values()].reduce((s, h) => s + h, 0);
  const activeCount = activeMap.size;

  return (
    <div className="space-y-6">
      <PageHeader title="Shift Hours" subtitle="All staff · current rota period" />

      {/* Summary stats */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-card border rounded-xl p-5 shadow-soft">
          <div className="flex items-center gap-2 mb-1 text-muted-foreground">
            <Users className="h-4 w-4" />
            <p className="text-xs uppercase tracking-wide font-medium">Total staff</p>
          </div>
          <p className="text-3xl font-bold">{nurses.length}</p>
        </div>
        <div className="bg-card border rounded-xl p-5 shadow-soft">
          <div className="flex items-center gap-2 mb-1 text-muted-foreground">
            <Timer className="h-4 w-4" />
            <p className="text-xs uppercase tracking-wide font-medium">Hours logged</p>
          </div>
          <p className="text-3xl font-bold">{fmtHours(totalHours)}</p>
          <p className="text-xs text-muted-foreground mt-1">this rota period</p>
        </div>
        <div className="bg-card border rounded-xl p-5 shadow-soft">
          <div className="flex items-center gap-2 mb-1 text-muted-foreground">
            <Clock className="h-4 w-4" />
            <p className="text-xs uppercase tracking-wide font-medium">Active now</p>
          </div>
          <p className="text-3xl font-bold text-emerald-600">{activeCount}</p>
          <p className="text-xs text-muted-foreground mt-1">shifts in progress</p>
        </div>
      </div>

      {/* Facility filter */}
      <FacilityChips value={facilityFilter} onChange={setFacilityFilter} showAll />

      {/* Status filter + search */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2">
          {(
            [
              { key: "all", label: "All" },
              { key: "active", label: "Active" },
              { key: "inactive", label: "Inactive" },
            ] as const
          ).map((s) => (
            <button
              key={s.key}
              type="button"
              onClick={() => setStatusFilter(s.key)}
              className={cn(
                "h-9 px-4 rounded-xl border text-sm font-medium transition-all",
                statusFilter === s.key
                  ? "bg-primary text-primary-foreground border-primary shadow-sm"
                  : "bg-card text-muted-foreground border hover:bg-muted",
              )}
            >
              {s.label}
            </button>
          ))}
        </div>
        <input
          type="search"
          placeholder="Search by name, ward or facility…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="h-9 px-3 w-full sm:w-72 rounded-md border bg-card text-sm outline-none focus:ring-2 focus:ring-ring"
        />
        <span className="text-xs text-muted-foreground">{filtered.length} staff</span>
      </div>

      {/* Table */}
      <div className="bg-card border rounded-xl shadow-soft overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="text-left px-4 py-3 font-semibold">Nurse</th>
                <th className="text-left px-4 py-3 font-semibold">Ward</th>
                <th className="text-left px-4 py-3 font-semibold">Facility</th>
                <th className="text-right px-4 py-3 font-semibold">Shifts</th>
                <th className="text-right px-4 py-3 font-semibold">Current Period Hours</th>
                <th className="text-left px-4 py-3 font-semibold w-40">Progress</th>
                <th className="text-right px-4 py-3 font-semibold">Late</th>
                <th className="text-left px-4 py-3 font-semibold">Status</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((n) => {
                const hrs = hoursMap.get(n.id) ?? 0;
                const shifts = shiftsMap.get(n.id) ?? 0;
                const lateCount = lateMap.get(n.id) ?? 0;
                // Total hours this nurse is actually rostered for this period, computed
                // from her own shift_assignments (9h per M/MWC, 15h per N/NC — including
                // LEAVE cells via pre_leave_shift) — not the manually-set target_hours,
                // which is a fixed figure that doesn't reflect what she's really scheduled.
                const target = unknownScheduledHours.has(n.id)
                  ? null
                  : (scheduledHoursMap.get(n.id) ?? n.target_hours ?? 180);
                const pct =
                  target && target > 0 ? Math.min(Math.round((hrs / target) * 100), 100) : 0;
                const activeEntry = activeMap.get(n.id);
                const isActive = !!activeEntry;
                return (
                  <tr key={n.id} className="border-t hover:bg-muted/30">
                    <td className="px-4 py-3">
                      <p className="font-medium">{n.name}</p>
                      <p className="text-xs text-muted-foreground">{n.role}</p>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {n.ward?.split("|")[0] ?? "—"}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">{n.facility ?? "—"}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{shifts}</td>
                    <td className="px-4 py-3 text-right tabular-nums font-semibold">
                      {fmtHours(hrs)}
                      <span className="text-xs font-normal text-muted-foreground ml-1">
                        {target === null
                          ? "/ scheduled hours unavailable"
                          : `/ ${fmtHours(target)}`}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="h-2 rounded-full bg-muted overflow-hidden w-32">
                        <Progress value={pct} className="h-full rounded-full" />
                      </div>
                      <p className="text-[10px] text-muted-foreground mt-0.5">
                        {target === null ? "Shift definition needs review" : `${pct}%`}
                      </p>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {lateCount > 0 ? (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full">
                          <AlertTriangle className="h-3 w-3" />
                          {lateCount}
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {isActive ? (
                        <div className="flex items-center gap-2">
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                            Active
                          </span>
                          <button
                            type="button"
                            onClick={() => openEndModal(n.id, n.name)}
                            className="text-xs px-2 py-0.5 rounded border border-destructive text-destructive hover:bg-destructive hover:text-destructive-foreground transition-colors"
                          >
                            End shift
                          </button>
                        </div>
                      ) : hrs > 0 ? (
                        <span className="text-xs text-muted-foreground">Logged hours</span>
                      ) : (
                        <span className="text-xs text-muted-foreground">No logs yet</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── Admin end-shift modal ─────────────────────────────────────────── */}
      {endModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="bg-card border rounded-xl shadow-xl p-6 w-full max-w-sm space-y-4">
            <h2 className="font-semibold text-base">End shift for {endModal.nurseName}</h2>
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground uppercase tracking-wide font-medium">
                Shift started
              </p>
              <p className="text-sm font-medium">
                {new Date(endModal.startedAt).toLocaleTimeString("en-GB", {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </p>
            </div>
            <div className="space-y-1">
              <label
                className="text-xs text-muted-foreground uppercase tracking-wide font-medium"
                htmlFor="end-time-input"
              >
                Actual end time
              </label>
              <input
                id="end-time-input"
                type="datetime-local"
                value={endTimeInput}
                onChange={(e) => setEndTimeInput(e.target.value)}
                className="h-9 w-full px-3 rounded-md border bg-background text-sm outline-none focus:ring-2 focus:ring-ring"
              />
              {endTimeInput && (
                <p className="text-xs text-muted-foreground">
                  Hours logged:{" "}
                  <span className="font-semibold text-foreground">
                    {fmtHours(
                      Math.max(
                        0,
                        Math.round(
                          ((Math.min(
                            new Date(endTimeInput).getTime(),
                            Date.parse(endModal.expectedEnd),
                          ) -
                            new Date(endModal.startedAt).getTime()) /
                            3600000) *
                            100,
                        ) / 100,
                      ),
                    )}
                  </span>{" "}
                  (to the scheduled end at {fmtTime(endModal.expectedEnd)} at most)
                </p>
              )}
            </div>
            {endTimeInput &&
              shiftEnd.mode === "manual" &&
              minutesPastEnd(endModal.expectedEnd, new Date(endTimeInput)) >
                shiftEnd.late_grace_minutes && (
                <div className="space-y-1">
                  <label
                    className="text-xs text-muted-foreground uppercase tracking-wide font-medium"
                    htmlFor="end-reason-input"
                  >
                    Reason for the late clock-out (optional)
                  </label>
                  <textarea
                    id="end-reason-input"
                    value={endReason}
                    onChange={(e) => setEndReason(e.target.value)}
                    maxLength={500}
                    rows={2}
                    placeholder="Left blank: recorded as ended by a manager"
                    className="w-full px-3 py-2 rounded-md border bg-background text-sm resize-none outline-none focus:ring-2 focus:ring-ring"
                  />
                  <p className="text-xs text-muted-foreground">
                    {fmtMinutes(minutesPastEnd(endModal.expectedEnd, new Date(endTimeInput)))} past
                    the scheduled end will go for overtime review.
                  </p>
                </div>
              )}
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={() => setEndModal(null)}
                disabled={saving}
                className="h-9 px-4 rounded-md border text-sm hover:bg-muted disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmAdminEndShift}
                disabled={saving || !endTimeInput}
                className="h-9 px-4 rounded-md bg-destructive text-destructive-foreground text-sm font-medium hover:bg-destructive/90 disabled:opacity-50"
              >
                {saving ? "Saving…" : "Confirm end"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
