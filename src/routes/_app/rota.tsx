/* eslint-disable prettier/prettier */
import { useHospitalFacilities } from "@/lib/use-hospital-facilities";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  assignmentDescription,
  scheduledHoursByNurse,
  type AssignmentDefinition,
  type ScheduledShift,
} from "@/lib/assignment-shift-definition";
import { PageHeader } from "@/components/PageHeader";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { addDaysYmd, rotaPeriodLabel, rotaToday } from "@/lib/rota-window";
import { fetchRotaPeriod, useRotaPeriod } from "@/lib/use-current-rota-period";
import { logAudit } from "@/lib/audit";
import { NURSE_TIER_ROLES } from "@/lib/auth-context";
import {
  AlertTriangle,
  CalendarDays,
  CheckCircle,
  Users,
  Wand2,
  Trash2,
  Send,
  ChevronLeft,
  ChevronRight,
  Search,
  X,
  Lock,
  Clock,
  Building2,
  RefreshCw,
} from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Key,
  type ReactElement,
} from "react";
import { useAuth } from "@/lib/auth-context";
import {
  generateSchedule,
  summariseViolations,
  type ShiftCode,
  type NurseInput,
  type WardInput,
  type LeaveInput,
  type ExtraShift,
} from "@/lib/auto-schedule";
import { isGlobalHead, isInternType, isMatron, isPorterType } from "@/lib/role-groups";
import {
  CATEGORY_LABELS,
  LOCATION_SWITCH_LABELS,
  LOCATION_SWITCH_SHORT,
  dutyTotals,
  locationSwitchKind,
  splitByCategory,
} from "@/lib/rota-teams";
import {
  GENDER_LABELS,
  GENDER_STYLE,
  genderOf,
  noMaleDays,
  shiftMix,
  useGenderBalance,
} from "@/lib/gender-balance";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogClose,
} from "@/components/ui/dialog";

export const Route = createFileRoute("/_app/rota")({
  validateSearch: (search: Record<string, unknown>) => ({
    myOnly: search.myOnly === true || search.myOnly === "true",
  }),
  head: () => ({
    meta: [
      { title: "Rota — Nurses Rota" },
      {
        name: "description",
        content: "Monthly staff rota with auto-scheduling and drag-and-drop manual edits.",
      },
    ],
  }),
  component: RotaPage,
});

const shiftStyles: Record<ShiftCode, string> = {
  M: "bg-amber-100 text-amber-900 border-amber-200",
  N: "bg-indigo-200 text-indigo-900 border-indigo-300",
  OFF: "bg-muted text-muted-foreground border-transparent",
  LEAVE: "bg-rose-100 text-rose-900 border-rose-200",
  NC: "bg-purple-200 text-purple-900 border-purple-300",
  MWC: "bg-cyan-100 text-cyan-900 border-cyan-200",
};
// Hospital-defined codes have no fixed palette entry; they share one style and
// are identified by their code and saved name.
const customShiftStyle = "bg-teal-100 text-teal-900 border-teal-200";
function shiftClass(code: string) {
  return shiftStyles[code as ShiftCode] ?? customShiftStyle;
}

// Short cell labels for each leave type — cells are tiny (10px font), so
// full names like "Compassionate Leave" don't fit. Falls back to the
// generic "LEAVE" for any type not listed here (or when leave_type is
// missing, e.g. a cell flipped before this tracking existed).
const LEAVE_TYPE_ABBR: Record<string, string> = {
  Sick: "SICK",
  Annual: "ANN",
  Emergency: "EMRG",
  Maternity: "MAT",
  "Public Holiday": "PH",
  "Study Leave": "STUDY",
  "Compassionate Leave": "COMP",
  "Leave of Absence": "LOA",
};

function parseWards(ward: string | null): string[] {
  if (!ward) return [];
  return ward.split("|").filter(Boolean);
}

function todayYmd() {
  const t = new Date();
  const m = String(t.getMonth() + 1).padStart(2, "0");
  const d = String(t.getDate()).padStart(2, "0");
  return `${t.getFullYear()}-${m}-${d}`;
}

// ── Windowed grid body ──────────────────────────────────────────────────────
// A month for a large facility is hundreds of rows × 28–31 day cells, plus a
// sticky name cell per row. Keeping all of them in the page made scrolling
// (up/down and sideways) stutter on phones. Only the rows in and near view are
// rendered; spacer rows stand in for the rest so the scrollbar stays right.
const ROW_ESTIMATE_PX = 48;
const ROW_OVERSCAN_PX = 900;
// The rendered rows are kept while they still cover the view plus this margin,
// so small height corrections never move the window.
const ROW_KEEP_MARGIN_PX = 300;
// Measuring can change column widths and so row heights (auto table layout,
// notably in Firefox); cap the follow-up corrections so they always settle.
const MAX_MEASURE_CORRECTIONS = 3;

function WindowedRows({ rows, colSpan }: { rows: ReactElement[]; colSpan: number }) {
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const heights = useRef(new Map<Key, number>());
  const [range, setRange] = useState({ start: 0, end: Math.min(rows.length, 30) });
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const offsets = useCallback(() => {
    const list = rowsRef.current;
    const tops = new Array<number>(list.length + 1);
    tops[0] = 0;
    for (let i = 0; i < list.length; i++) {
      tops[i + 1] = tops[i] + (heights.current.get(list[i].key ?? i) ?? ROW_ESTIMATE_PX);
    }
    return tops;
  }, []);

  const update = useCallback(() => {
    const body = bodyRef.current;
    if (!body) return;
    const scroller = document.getElementById("main-scroll");
    const viewTop = scroller ? scroller.getBoundingClientRect().top : 0;
    const viewHeight = scroller ? scroller.clientHeight : window.innerHeight;
    // Window position measured from the top of the table body.
    const viewFrom = viewTop - body.getBoundingClientRect().top;
    const viewTo = viewFrom + viewHeight;
    const tops = offsets();
    const n = rowsRef.current.length;
    setRange((r) => {
      const s = Math.min(r.start, n);
      const e = Math.min(r.end, n);
      // Still covered (with margin): keep the window as it is.
      if (
        tops[s] <= Math.max(0, viewFrom - ROW_KEEP_MARGIN_PX) &&
        tops[e] >= Math.min(tops[n], viewTo + ROW_KEEP_MARGIN_PX)
      )
        return r;
      const from = viewFrom - ROW_OVERSCAN_PX;
      const to = viewTo + ROW_OVERSCAN_PX;
      let start = 0;
      while (start < n && tops[start + 1] < from) start++;
      let end = start;
      while (end < n && tops[end] < to) end++;
      return r.start === start && r.end === end ? r : { start, end };
    });
  }, [offsets]);
  const corrections = useRef(0);
  const correctionFrame = useRef(0);

  // Follow the scroll box (and window resizes), at most once per frame.
  useEffect(() => {
    const scroller: HTMLElement | Window = document.getElementById("main-scroll") ?? window;
    let frame = 0;
    const onScroll = () => {
      corrections.current = 0;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [update]);

  // New rows (period, filter or schedule change): recompute the window.
  useLayoutEffect(() => {
    corrections.current = 0;
    update();
  }, [rows, update]);
  useEffect(() => () => cancelAnimationFrame(correctionFrame.current), []);

  // Record the real height of every rendered row; correct the window if the
  // estimates were off.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    let changed = false;
    // Children: top spacer, the rendered rows, bottom spacer.
    for (let i = 1; i < body.rows.length - 1; i++) {
      const row = rows[range.start + i - 1];
      if (!row) break;
      const k = row.key ?? range.start + i - 1;
      const h = body.rows[i].getBoundingClientRect().height;
      if (h > 0 && Math.abs((heights.current.get(k) ?? -1) - h) > 0.5) {
        heights.current.set(k, h);
        changed = true;
      }
    }
    // Correct on the next frame, never synchronously: a table whose row
    // heights keep shifting must not loop inside one React commit.
    if (changed && corrections.current < MAX_MEASURE_CORRECTIONS && !correctionFrame.current) {
      corrections.current++;
      correctionFrame.current = requestAnimationFrame(() => {
        correctionFrame.current = 0;
        update();
      });
    }
  });

  const start = Math.min(range.start, rows.length);
  const end = Math.min(range.end, rows.length);
  const tops = offsets();
  const spacer = (key: string, height: number) => (
    <tr key={key} aria-hidden style={{ height }}>
      <td colSpan={colSpan} style={{ padding: 0, border: 0 }} />
    </tr>
  );
  return (
    <tbody ref={bodyRef}>
      {spacer("__top", tops[start])}
      {rows.slice(start, end)}
      {spacer("__bottom", tops[rows.length] - tops[end])}
    </tbody>
  );
}

function ymd(d: Date) {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

type Assignment = AssignmentDefinition & {
  shift_definition_run_id?: string | null;
  scheduling_run_id?: string | null;
  id: string;
  nurse_id: string;
  ward: string | null;
  shift_date: string;
  shift: ShiftCode;
  status: string;
  pre_leave_shift?: ShiftCode | null;
  leave_type?: string | null;
  // Set when a switch moved this duty to another location.
  work_facility?: string | null;
};

type GenForm = {
  startDate: string;
  facility: string;
  ward: string;
};

type FacilityWideGroup = "matron" | "head" | "porter" | "intern";

function RotaPage() {
  const FACILITIES = useHospitalFacilities();
  const {
    canEditRota,
    canAutoGenerate,
    canSubmitApproval,
    canRequestRotaEditAccess,
    isAdmin,
    user,
    nurseFacility,
    nurseId,
    activeRole,
    canViewGenderMixWarning,
    approverName,
  } = useAuth();
  // Who approves rotas and grants edit access at this hospital (e.g. "CNO").
  const rotaApprover = approverName("approve_rota");
  const editAccessApprover = approverName("grant_rota_edit_access");
  const approvedBadge = rotaApprover === "CNO" ? "CNO ✓" : "Approved ✓";
  const { myOnly } = Route.useSearch();
  // Optional per hospital (Scheduling → Gender mix); all off unless turned on.
  const genderMix = useGenderBalance();
  const { colourCoding, distribution: showGenderSplit } = genderMix;
  // The warning (banner and highlighted cells) is a role permission, set in Permissions.
  const noMaleWarning = genderMix.noMaleWarning && canViewGenderMixWarning;
  const [showNoMaleList, setShowNoMaleList] = useState(false);
  const isNurseTier = activeRole !== null && NURSE_TIER_ROLES.some((r) => r === activeRole);
  // Rota periods are calendar months (a hospital moving off 28-day periods has
  // one short transition period). Past periods are read-only.
  const [periodDate, setPeriodDate] = useState<string | null>(null);
  const [calendarDay, setCalendarDay] = useState(rotaToday);
  useEffect(() => {
    const refreshDay = () => setCalendarDay(rotaToday());
    const timer = window.setInterval(refreshDay, 30_000);
    window.addEventListener("focus", refreshDay);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshDay);
    };
  }, []);
  const { data: currentPeriod, isLoading: currentPeriodLoading } = useRotaPeriod(calendarDay);
  const { data: viewedPeriod, isLoading: viewedPeriodLoading } = useRotaPeriod(
    periodDate ?? calendarDay,
  );
  const period = viewedPeriod ?? currentPeriod;
  // -1 past, 0 current, 1 future (navigation stops at the next period).
  const startOffset =
    !period || !currentPeriod ? 0 : Math.sign(period.start.localeCompare(currentPeriod.start));
  const pastPeriod = startOffset < 0;
  const canEdit = canEditRota && !pastPeriod;
  const canGenerate = canAutoGenerate && !pastPeriod;
  const canSubmit = canSubmitApproval && !pastPeriod;
  // Full rota generation is admin-only, but adding a newly-created/reactivated
  // staff member to an existing rota is a narrower Head Nurse/Admin action.
  const canScheduleNewStaff = canGenerate || (canEdit && canSubmit);
  const qc = useQueryClient();

  const { data: workflowStatus } = useQuery<{
    firstRotaPublished: boolean;
    nextPeriodStart?: string;
    leaveIsClosed?: boolean;
    nextRotaStage?: string;
  }>({
    queryKey: ["workflow-status"],
    staleTime: 5 * 60 * 1000,
    queryFn: () => api.get("/rpc/workflow-status"),
  });

  const fmtWD = (d?: string) =>
    d
      ? new Date(d.slice(0, 10) + "T00:00:00").toLocaleDateString("en-GB", {
          day: "numeric",
          month: "short",
          year: "numeric",
        })
      : "";

  // Only admin, CNO, and HR can switch facilities; everyone else is locked to their own.
  const canFilterFacility =
    activeRole === "admin" || activeRole === "cno" || activeRole === "hr_admin";
  const lockedFacility = !canFilterFacility && nurseFacility ? nurseFacility : null;

  // View state
  const [busy, setBusy] = useState(false);
  const [selectedFacility, setSelectedFacility] = useState(lockedFacility ?? "");
  const [selectedWard, setSelectedWard] = useState("");
  const [selectedFacilityWide, setSelectedFacilityWide] = useState("");
  const [selectedRole, setSelectedRole] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  // Effective facility for filtering: locked value takes priority over the dropdown state.
  // lockedFacility can resolve after mount (auth context loads async), so we can't rely
  // on useState(lockedFacility ?? "") alone — the initial value may have been "" when
  // nurseFacility was still null.
  const effectiveFacility = lockedFacility ?? selectedFacility;

  // Generate dialog
  const [genOpen, setGenOpen] = useState(false);
  const [genForm, setGenForm] = useState<GenForm>({
    startDate: todayYmd(),
    facility: "",
    ward: "",
  });

  // Facility-wide generation dialog
  const [fwDialogOpen, setFwDialogOpen] = useState(false);
  const [fwRoleGroup, setFwRoleGroup] = useState<FacilityWideGroup | null>(null);
  const [fwStartDate, setFwStartDate] = useState(todayYmd());
  const [fwRotateInterns, setFwRotateInterns] = useState(true);
  // Pending leave warning — populated by the pre-flight check in handleGenerate.
  const [genPendingLeaves, setGenPendingLeaves] = useState<
    { name: string; from: string; to: string }[]
  >([]);
  const [showAllLeaves, setShowAllLeaves] = useState(false);
  // Pending leave warning for the facility-wide (role group) dialog.
  const [fwPendingLeaves, setFwPendingLeaves] = useState<
    { name: string; from: string; to: string }[]
  >([]);
  const [showAllFwLeaves, setShowAllFwLeaves] = useState(false);

  // Per-user notification state (for bell, pending-leave-check etc.)
  const { data: allNotifs } = useQuery({
    queryKey: ["notif-state", user?.id],
    enabled: !!user?.id,
    staleTime: 60 * 1000,
    queryFn: () => api.get<{ notif_key: string; is_read: boolean }[]>("/notifications"),
  });

  // Facility-level regen keys — visible to ALL head nurses/admins for the facility,
  // regardless of whether a per-user notification_state row exists for them.
  const regenFacilitySlug = effectiveFacility
    ? effectiveFacility.toLowerCase().replace(/\s+/g, "_")
    : null;
  const { data: facilityRegenKeys = [], refetch: refetchRegenKeys } = useQuery<string[]>({
    queryKey: ["regen-needed", regenFacilitySlug],
    enabled: canGenerate && !!regenFacilitySlug,
    staleTime: 30 * 1000,
    queryFn: () => api.get<string[]>(`/notifications/regen-needed?facility=${regenFacilitySlug}`),
  });

  // Parse rota_regenerate_needed_${facilitySlug}_${periodStart}_${wardSlug} keys.
  function parseRegenKey(key: string) {
    const prefix = "rota_regenerate_needed_";
    if (!key.startsWith(prefix)) return null;
    const rest = key.slice(prefix.length);
    const dateMatch = rest.match(/(\d{4}-\d{2}-\d{2})/);
    if (!dateMatch) return null;
    const periodStart = dateMatch[1];
    const halves = rest.split(periodStart);
    const facilitySlug = halves[0].replace(/_$/, "");
    const wardSlug = (halves[1] ?? "").replace(/^_/, "");
    return { facilitySlug, periodStart, wardSlug };
  }

  // Return unread regen keys for a specific ward/group slug.
  // Uses the facility-level list so all head nurses see it, not just the one whose
  // per-user row was created. Empty wardSlugs (very old format) match any target;
  // specific slugs must match exactly so unrelated cards are never affected.
  function regenKeysFor(targetWardSlug: string): string[] {
    if (!canGenerate || !regenFacilitySlug) return [];
    return facilityRegenKeys.filter((key) => {
      const parsed = parseRegenKey(key);
      if (!parsed || parsed.facilitySlug !== regenFacilitySlug) return false;
      if (parsed.wardSlug && parsed.wardSlug !== targetWardSlug) return false;
      return true;
    });
  }
  function isRegenNeededFor(targetWardSlug: string) {
    return regenKeysFor(targetWardSlug).length > 0;
  }

  async function regenerateFromRota(targetWardSlug: string, wardName?: string) {
    if (!user?.id || !effectiveFacility) return;
    setBusy(true);
    try {
      let scopedNurses = nurses.filter((n) => n.facility === effectiveFacility);
      if (wardName) {
        scopedNurses = scopedNurses.filter((n) =>
          n.ward ? parseWards(n.ward).includes(wardName) : false,
        );
      } else if (targetWardSlug === "matron") {
        scopedNurses = scopedNurses.filter((n) => isMatron(n.role, n.facility));
      } else if (targetWardSlug === "head") {
        scopedNurses = scopedNurses.filter((n) => isGlobalHead(n.role, n.facility));
      } else if (targetWardSlug === "porter") {
        scopedNurses = scopedNurses.filter((n) => isPorterType(n.role, n.facility));
      } else if (targetWardSlug === "intern") {
        scopedNurses = scopedNurses.filter((n) => isInternType(n.role, n.facility));
      } else {
        scopedNurses = scopedNurses.filter(
          (n) =>
            isMatron(n.role, n.facility) ||
            isGlobalHead(n.role, n.facility) ||
            isPorterType(n.role, n.facility) ||
            isInternType(n.role, n.facility),
        );
      }
      await api.post("/shift-assignments/reapply-leave", {
        nurse_ids: scopedNurses.map((n) => n.id),
        from_date: ymd(startDate),
        to_date: ymd(endDate),
      });
      const keysToMark = regenKeysFor(targetWardSlug);
      if (keysToMark.length > 0) {
        // Mark as read for ALL users so the alert clears everywhere at once.
        await api.post("/notifications/regen-mark-read", { notif_keys: keysToMark });
        refetchRegenKeys();
        qc.invalidateQueries({ queryKey: ["regen-needed"] });
      }
      qc.invalidateQueries({ queryKey: ["assignments"] });
      toast.success("Leave re-applied to draft. Review the rota then go to Approvals to submit.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Regenerate failed");
    } finally {
      setBusy(false);
    }
  }

  // Extra shifts added by safety enforcement during the last auto-generate run.
  const [extraShifts, setExtraShifts] = useState<ExtraShift[]>([]);

  // Drag — ref for event handlers (synchronous), state only for visual ring
  const draggingRef = useRef<Assignment | null>(null);
  const [dragging, setDragging] = useState<Assignment | null>(null);

  // Shift picker popover — opened by clicking a draft cell
  type ShiftPicker = {
    nurseId: string;
    dateStr: string;
    ward: string | null;
    existingId: string | null;
    x: number;
    y: number;
    above: boolean;
  };
  const [shiftPicker, setShiftPicker] = useState<ShiftPicker | null>(null);

  // ── Computed dates ────────────────────────────────────────────────────────
  // The viewed rota period from the server; until it loads, the calendar month.
  const windowLoading = currentPeriodLoading || viewedPeriodLoading;
  const startDate = useMemo(() => {
    if (period) return new Date(period.start + "T00:00:00");
    const today = new Date(calendarDay + "T00:00:00");
    return new Date(today.getFullYear(), today.getMonth(), 1);
  }, [period, calendarDay]);

  const endDate = useMemo(() => {
    if (period) return new Date(period.end + "T00:00:00");
    return new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0);
  }, [period, startDate]);
  const periodDays = Math.round((endDate.getTime() - startDate.getTime()) / 86_400_000) + 1;
  const periodLabel = rotaPeriodLabel(ymd(startDate), ymd(endDate));
  // Month periods also show their dates; other periods' labels already do.
  const periodSummary = `${
    periodLabel.includes("–")
      ? periodLabel
      : `${periodLabel} · ${startDate.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} – ${endDate.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`
  } · ${periodDays} days`;

  // ── Head-nurse edit-access request (draft editing is now request-gated) ───
  const editUnit = selectedWard || (selectedFacilityWide as string) || null;
  const editUnitIsWard = !!selectedWard;
  const { data: myEditRequests = [] } = useQuery<
    { id: string; status: "Pending" | "Approved" | "Declined"; revoked_at: string | null }[]
  >({
    queryKey: ["my-rota-edit-request", effectiveFacility, editUnit, ymd(startDate), user?.id],
    enabled: activeRole === "head_nurse" && !!effectiveFacility && !!editUnit && !!user?.id,
    queryFn: () =>
      api.get(
        `/rota-edit-requests?facility=${encodeURIComponent(effectiveFacility)}&${
          editUnitIsWard ? `ward=${encodeURIComponent(editUnit!)}` : `role_group=${editUnit}`
        }&period_start=${ymd(startDate)}&requested_by=${user!.id}`,
      ),
  });
  // Most recent request for this unit/period (the API already orders by created_at DESC).
  const myEditRequest = myEditRequests[0] ?? null;
  const hasActiveEditGrant = myEditRequest?.status === "Approved" && !myEditRequest.revoked_at;
  const [showEditRequestModal, setShowEditRequestModal] = useState(false);
  const [editRequestReason, setEditRequestReason] = useState("");
  const [submittingEditRequest, setSubmittingEditRequest] = useState(false);

  async function requestEditAccess() {
    if (!editUnit || !effectiveFacility || !editRequestReason.trim()) return;
    setSubmittingEditRequest(true);
    try {
      await api.post("/rota-edit-requests", {
        facility: effectiveFacility,
        ward: editUnitIsWard ? editUnit : null,
        role_group: editUnitIsWard ? null : editUnit,
        period_start: ymd(startDate),
        period_end: ymd(endDate),
        reason: editRequestReason.trim(),
      });
      toast.success(`Edit access requested — ${editAccessApprover} will review it shortly`);
      setShowEditRequestModal(false);
      setEditRequestReason("");
      qc.invalidateQueries({ queryKey: ["my-rota-edit-request"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to request edit access");
    } finally {
      setSubmittingEditRequest(false);
    }
  }

  const days = useMemo(
    () =>
      Array.from({
        length: Math.round((endDate.getTime() - startDate.getTime()) / 86_400_000) + 1,
      }).map((_, d) => {
        const dt = new Date(startDate);
        dt.setDate(dt.getDate() + d);
        return dt;
      }),
    [startDate, endDate],
  );

  // ── Data queries ─────────────────────────────────────────────────────────
  const { data: nurses = [] } = useQuery<NurseInput[]>({
    queryKey: ["nurses"],
    queryFn: () => api.get<NurseInput[]>("/nurses"),
  });
  // Staff removed from the rota during this period: shown (read-only) for the
  // days they worked, never used for generation.
  const { data: leftStaff = [] } = useQuery<(NurseInput & { left_on: string | null })[]>({
    queryKey: ["nurses", "left", ymd(startDate)],
    queryFn: () => api.get(`/nurses?left_since=${ymd(startDate)}`),
  });
  const leftOn = useMemo(
    () => new Map(leftStaff.map((n) => [n.id, (n.left_on ?? "").slice(0, 10)])),
    [leftStaff],
  );

  const { data: leave = [] } = useQuery<LeaveInput[]>({
    queryKey: ["leave"],
    queryFn: async () => {
      const sixMonthsAgo = new Date();
      sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
      const cutoff = `${sixMonthsAgo.getFullYear()}-${String(sixMonthsAgo.getMonth() + 1).padStart(2, "0")}-${String(sixMonthsAgo.getDate()).padStart(2, "0")}`;
      return api.get<LeaveInput[]>(`/leave-requests?to_date_gte=${cutoff}`);
    },
  });

  // When a specific facility is selected, scope the query to that facility's nurses.
  // When "All Facilities" is selected (effectiveFacility = ""), omit the nurse_ids
  // filter entirely — passing every UUID in the URL can exceed nginx's header-size
  // limit and the server returns [] with no error.  Our Express API has no row cap,
  // so querying by date range alone is safe.
  // Includes staff who left during this period, so the days they worked show.
  const displayNurseIds = useMemo(
    () =>
      effectiveFacility
        ? [...nurses, ...leftStaff].filter((n) => n.facility === effectiveFacility).map((n) => n.id)
        : null, // null = no nurse filter (all facilities)
    [nurses, leftStaff, effectiveFacility],
  );

  // One rota period's assignments, for the given staff (null = everyone).
  const fetchWindowAssignments = (from: string, to: string, ids: string[] | null) => {
    const statusParam = isNurseTier ? "&status=published" : "";
    const nurseParam = ids && ids.length > 0 ? `&nurse_ids=${ids.join(",")}` : "";
    return api.get<Assignment[]>(
      `/shift-assignments?from=${from}&to=${to}${nurseParam}${statusParam}&include_shift_definition=true&include_edit_options=true`,
    );
  };

  const { data: assignments = [], isLoading: assignmentsLoading } = useQuery({
    // Key on effectiveFacility instead of nurseIds.length so a facility-switch
    // always triggers a fresh fetch even when both facilities have the same nurse count.
    queryKey: [
      "assignments",
      ymd(startDate),
      ymd(endDate),
      effectiveFacility,
      isNurseTier,
      leftStaff.length,
    ],
    // Wait until the window start is known so we don't fetch for the wrong date range,
    // flash an empty state, then refetch — causing the visible flicker on page load.
    enabled: nurses.length > 0 && !windowLoading,
    queryFn: () => fetchWindowAssignments(ymd(startDate), ymd(endDate), displayNurseIds),
  });

  // Once this period has loaded, quietly load the previous and next periods so
  // changing period is instant (same cache keys the page asks for).
  useEffect(() => {
    if (!period || assignmentsLoading || nurses.length === 0) return;
    let cancelled = false;
    const idle =
      window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 400) as number);
    const cancelIdle = window.cancelIdleCallback ?? window.clearTimeout;
    const handle = idle(async () => {
      for (const date of [addDaysYmd(period.start, -1), addDaysYmd(period.end, 1)]) {
        if (cancelled) return;
        try {
          const next = await qc.fetchQuery({
            queryKey: ["rota-period", date],
            queryFn: () => fetchRotaPeriod(date),
            staleTime: 5 * 60 * 1000,
          });
          const left = await qc.fetchQuery({
            queryKey: ["nurses", "left", next.start],
            queryFn: () =>
              api.get<(NurseInput & { left_on: string | null })[]>(
                `/nurses?left_since=${next.start}`,
              ),
            staleTime: 60 * 1000,
          });
          if (cancelled) return;
          const ids = effectiveFacility
            ? [...nurses, ...left].filter((n) => n.facility === effectiveFacility).map((n) => n.id)
            : null;
          await qc.prefetchQuery({
            queryKey: [
              "assignments",
              next.start,
              next.end,
              effectiveFacility,
              isNurseTier,
              left.length,
            ],
            queryFn: () => fetchWindowAssignments(next.start, next.end, ids),
            staleTime: 60 * 1000,
          });
        } catch {
          // Prefetching is best-effort; the period loads normally when opened.
        }
      }
    });
    return () => {
      cancelled = true;
      cancelIdle(handle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per loaded view
  }, [period?.start, period?.end, assignmentsLoading, effectiveFacility, isNurseTier]);

  // Duties other locations' staff work here after a switch between locations.
  const { data: visitingAssignments = [] } = useQuery({
    queryKey: ["visiting-assignments", ymd(startDate), ymd(endDate), effectiveFacility],
    enabled: !!effectiveFacility && !windowLoading,
    queryFn: () =>
      api.get<Assignment[]>(
        `/shift-assignments?from=${ymd(startDate)}&to=${ymd(endDate)}&work_facility=${encodeURIComponent(effectiveFacility)}&status=published&include_shift_definition=true`,
      ),
  });

  // Combined: true while the window start OR the assignments are still loading.
  const isLoading = windowLoading || assignmentsLoading;
  const facilityHasCurrentSchedule = useMemo(
    () => !isLoading && assignments.length > 0,
    [isLoading, assignments],
  );

  // Filled locum requests for this window — used to highlight locum cells.
  const { data: locumFilled = [] } = useQuery({
    queryKey: ["locum-filled-rota", ymd(startDate), ymd(endDate)],
    queryFn: () =>
      api.get<{ accepted_by_nurse_id: string | null; shift_date: string; shift: string }[]>(
        `/locum/requests?status=filled&from=${ymd(startDate)}&to=${ymd(endDate)}`,
      ),
  });

  // ── Derived data ─────────────────────────────────────────────────────────
  const cellMap = useMemo(() => {
    const m = new Map<string, Assignment>();
    assignments.forEach((a) => m.set(`${a.nurse_id}|${a.shift_date.slice(0, 10)}`, a));
    return m;
  }, [assignments]);

  // "nurseId|date" keys for every filled locum shift in this window.
  const locumCellSet = useMemo(() => {
    const s = new Set<string>();
    locumFilled.forEach((lr) => {
      if (lr.accepted_by_nurse_id)
        s.add(`${lr.accepted_by_nurse_id}|${lr.shift_date.slice(0, 10)}`);
    });
    return s;
  }, [locumFilled]);

  const { data: switchFilled = [] } = useQuery({
    queryKey: ["switch-filled-rota", ymd(startDate), ymd(endDate)],
    queryFn: () =>
      api.get<
        {
          nurse_id: string | null;
          switch_nurse_b: string | null;
          from_date: string;
          reason: string | null;
        }[]
      >(`/leave-requests?type=Swap&status=Approved&from=${ymd(startDate)}&to=${ymd(endDate)}`),
  });

  // "nurseId|date" → kind of switch between locations, for both nurses involved.
  const locationSwitchByCell = useMemo(() => {
    const m = new Map<string, keyof typeof LOCATION_SWITCH_LABELS>();
    switchFilled.forEach((sw) => {
      const kind = locationSwitchKind(sw.reason);
      if (!kind) return;
      const date = sw.from_date.slice(0, 10);
      if (sw.nurse_id) m.set(`${sw.nurse_id}|${date}`, kind);
      // Nurse B is also recorded in the request text (SHIFT_SWITCH|nurseBId|…).
      const nurseB = sw.switch_nurse_b ?? sw.reason?.split("|")[1];
      if (nurseB) m.set(`${nurseB}|${date}`, kind);
    });
    return m;
  }, [switchFilled]);

  // "nurseId|date" keys for every nurse on either side of an approved shift
  // switch in this window — both the original nurse and the covering one,
  // so either cell involved is visually distinguishable on the grid.
  const switchCellSet = useMemo(() => {
    const s = new Set<string>();
    switchFilled.forEach((sw) => {
      const date = sw.from_date.slice(0, 10);
      if (sw.nurse_id) s.add(`${sw.nurse_id}|${date}`);
      if (sw.switch_nurse_b) s.add(`${sw.switch_nurse_b}|${date}`);
    });
    return s;
  }, [switchFilled]);

  // Scheduled hours per nurse for the current period, split into worked vs
  // leave-credited so the UI can show both the actual hours the nurse is to
  // work and the total including the hours leave replaced — not just a
  // merged figure.
  const nurseScheduledHours = useMemo(() => scheduledHoursByNurse(assignments), [assignments]);

  const extraShiftIds = useMemo(() => new Set(extraShifts.map((e) => e.nurseId)), [extraShifts]);

  // True once interns have non-draft (committed) assignments in the current view period.
  // Used to lock the rotation checkbox when interns are already in the approval pipeline.
  const internsAreScheduled = useMemo(() => {
    const facilityInternIds = new Set(
      nurses
        .filter((n) => isInternType(n.role, n.facility) && n.facility === effectiveFacility)
        .map((n) => n.id),
    );
    return assignments.some((a) => facilityInternIds.has(a.nurse_id) && a.status !== "draft");
  }, [assignments, nurses, effectiveFacility]);

  // Unique role values for the dropdown — exclude facility-wide groups (Matron, Coverage Nurse,
  // Porter, Nurse Intern) since those are filtered via their own cards, not the role dropdown.
  const availableRoles = useMemo(() => {
    const scoped = effectiveFacility
      ? nurses.filter((n) => n.facility === effectiveFacility)
      : nurses;
    return [
      ...new Set(
        scoped
          .filter(
            (n) =>
              !isGlobalHead(n.role, n.facility) &&
              !isMatron(n.role, n.facility) &&
              !isPorterType(n.role, n.facility) &&
              !isInternType(n.role, n.facility),
          )
          .map((n) => n.role)
          .filter(Boolean),
      ),
    ].sort();
  }, [nurses, effectiveFacility]);

  // View: nurses filtered by toolbar selects + search
  // For nurse role: derive which ward this user belongs to so we can lock the view.
  // All ward-specific nurse-tier roles are locked to their primary ward (not just "nurse").
  // Porter and other facility-wide roles have ward=null, so lockedWard stays null for them.
  const lockedWard =
    isNurseTier && nurseId
      ? ([...nurses, ...leftStaff].find((n) => n.id === nurseId)?.ward?.split("|")[0] ?? null)
      : null;

  const filteredNurses = useMemo(() => {
    let list = [...nurses, ...leftStaff];
    if (effectiveFacility) list = list.filter((n) => n.facility === effectiveFacility);

    if (lockedWard) {
      // Nurse viewing their own ward: include facility-wide roles so they see
      // matrons, coverage nurses and porters that appear in their ward's schedule.
      list = list.filter(
        (n) =>
          isGlobalHead(n.role, n.facility) ||
          isMatron(n.role, n.facility) ||
          isPorterType(n.role, n.facility) ||
          parseWards(n.ward).includes(lockedWard),
      );
    } else if (selectedWard) {
      // Manager clicked a ward chip: strict ward-only. Exclude all facility-wide roles.
      list = list.filter(
        (n) =>
          !isGlobalHead(n.role, n.facility) &&
          !isMatron(n.role, n.facility) &&
          !isPorterType(n.role, n.facility) &&
          !isInternType(n.role, n.facility) &&
          parseWards(n.ward).includes(selectedWard),
      );
    } else if (selectedFacilityWide) {
      // Manager clicked a facility-wide card: show only that role group.
      if (selectedFacilityWide === "matron")
        list = list.filter((n) => isMatron(n.role, n.facility));
      else if (selectedFacilityWide === "head")
        list = list.filter((n) => isGlobalHead(n.role, n.facility));
      else if (selectedFacilityWide === "porter")
        list = list.filter((n) => isPorterType(n.role, n.facility));
      else if (selectedFacilityWide === "intern")
        list = list.filter((n) => isInternType(n.role, n.facility));
    }
    // else: no selection → all nurses in facility (separated visually in the grid)

    if (selectedRole) list = list.filter((n) => n.role === selectedRole);
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter((n) => n.name.toLowerCase().includes(q));
    }
    if (myOnly && nurseId) list = list.filter((n) => n.id === nurseId);
    return list;
  }, [
    nurses,
    effectiveFacility,
    lockedWard,
    selectedWard,
    selectedFacilityWide,
    selectedRole,
    searchQuery,
    myOnly,
    nurseId,
    leftStaff,
  ]);

  // Staff from other locations working here after a switch between locations,
  // with the duties they work here. Shown with the ward (or facility-wide group)
  // they cover, using the same view filters as this location's own staff.
  const visitingStaff = useMemo(() => {
    if (!effectiveFacility) return [];
    const byNurse = new Map<string, Map<string, Assignment>>();
    for (const a of visitingAssignments) {
      const cells = byNurse.get(a.nurse_id) ?? new Map<string, Assignment>();
      cells.set(a.shift_date.slice(0, 10), a);
      byNurse.set(a.nurse_id, cells);
    }
    const facilityWide = (role: string) =>
      isGlobalHead(role) || isMatron(role) || isPorterType(role) || isInternType(role);
    const q = searchQuery.toLowerCase().trim();
    return [...byNurse].flatMap(([id, cells]) => {
      const nurse = nurses.find((n) => n.id === id);
      if (!nurse || nurse.facility === effectiveFacility) return [];
      const ward = [...cells.values()][0]?.ward ?? null;
      if (lockedWard && ward !== lockedWard && (ward || !facilityWide(nurse.role))) return [];
      if (selectedWard && (ward !== selectedWard || facilityWide(nurse.role))) return [];
      if (selectedFacilityWide) {
        const inGroup =
          selectedFacilityWide === "matron"
            ? isMatron(nurse.role)
            : selectedFacilityWide === "head"
              ? isGlobalHead(nurse.role)
              : selectedFacilityWide === "porter"
                ? isPorterType(nurse.role)
                : selectedFacilityWide === "intern" && isInternType(nurse.role);
        if (!inGroup) return [];
      }
      if (selectedRole && nurse.role !== selectedRole) return [];
      if (q && !nurse.name.toLowerCase().includes(q)) return [];
      if (myOnly && nurse.id !== nurseId) return [];
      return [{ nurse, ward, cells }];
    });
  }, [
    visitingAssignments,
    nurses,
    effectiveFacility,
    lockedWard,
    selectedWard,
    selectedFacilityWide,
    selectedRole,
    searchQuery,
    myOnly,
    nurseId,
  ]);

  // True once at least one assignment exists for the current window.
  // When a specific ward chip is selected, only count assignments for that ward's nurses —
  // stale facility-wide drafts (matrons, coverage nurses, porters) must not hide the empty state.
  const hasSchedule = useMemo(() => {
    if (isLoading) return false;
    if (selectedWard) {
      const wardIds = new Set(filteredNurses.map((n) => n.id));
      return assignments.some((a) => wardIds.has(a.nurse_id));
    }
    return assignments.length > 0;
  }, [isLoading, assignments, filteredNurses, selectedWard]);

  // Wards filtered by facility — shared by both the toolbar and generate dialog.
  // Deduplicated by name since the wards table can have multiple rows per ward name
  // (different shift configurations), and duplicates break the filter dropdown and
  // intern rotation cycle.
  const { data: facilityFilteredWards = [] } = useQuery<WardInput[]>({
    queryKey: ["wards-by-facility", effectiveFacility],
    queryFn: async () => {
      const url = effectiveFacility
        ? `/wards?facility_or_null=${encodeURIComponent(effectiveFacility)}`
        : "/wards";
      const rows = await api.get<WardInput[]>(url);
      const seen = new Set<string>();
      // Prefer facility-specific records over null-facility fallbacks when names collide.
      return [...rows]
        .sort((a, b) => (a.facility && !b.facility ? -1 : !a.facility && b.facility ? 1 : 0))
        .filter((w) => (seen.has(w.name) ? false : seen.add(w.name) && true));
    },
  });

  const { data: genWards = [] } = useQuery<WardInput[]>({
    queryKey: ["gen-wards", genForm.facility],
    queryFn: async () => {
      // Include wards explicitly tagged to this facility AND wards with no facility tag
      // (older records may not have facility set yet).
      const url = genForm.facility
        ? `/wards?facility_or_null=${encodeURIComponent(genForm.facility)}`
        : "/wards";
      const rows = await api.get<WardInput[]>(url);
      const seen = new Set<string>();
      // Prefer facility-specific records over null-facility fallbacks when names collide.
      return [...rows]
        .sort((a, b) => (a.facility && !b.facility ? -1 : !a.facility && b.facility ? 1 : 0))
        .filter((w) => (seen.has(w.name) ? false : seen.add(w.name) && true));
    },
  });

  // Nurse IDs and ward names scoped to the selected facility — used to prevent
  // cross-facility ward name collisions when checking existing assignments.
  const facilityNurseIds = useMemo(
    () => nurses.filter((n) => n.facility === genForm.facility).map((n) => n.id),
    [nurses, genForm.facility],
  );
  const facilityWardNames = useMemo(() => genWards.map((w) => w.name), [genWards]);

  // Wards that already have assignments in the date window FOR THIS FACILITY ONLY.
  // Filtering by both nurse_id (facility) and ward name prevents same-named wards
  // in other facilities (e.g. "IP Ward" in Ikoyi vs Ligali) from blocking each other.
  const {
    data: wardScheduleData = { fullyLocked: [], hasDraft: [] },
    isFetching: isFetchingScheduledWards,
  } = useQuery<{ fullyLocked: string[]; hasDraft: string[] }>({
    queryKey: [
      "gen-scheduled-wards",
      genForm.facility,
      genForm.startDate,
      ymd(endDate),
      facilityNurseIds,
      facilityWardNames,
    ],
    queryFn: async () => {
      if (facilityNurseIds.length === 0 || facilityWardNames.length === 0)
        return { fullyLocked: [], hasDraft: [] };
      const genEndDate = new Date(endDate);
      const nurseIdsParam = facilityNurseIds.join(",");
      const wardNamesParam = encodeURIComponent(facilityWardNames.join(","));
      const from = genForm.startDate;
      const to = ymd(genEndDate);
      const [anyData, draftData] = await Promise.all([
        api.get<{ ward: string }[]>(
          `/shift-assignments?nurse_ids=${nurseIdsParam}&from=${from}&to=${to}&ward_in=${wardNamesParam}`,
        ),
        api.get<{ ward: string }[]>(
          `/shift-assignments?nurse_ids=${nurseIdsParam}&from=${from}&to=${to}&ward_in=${wardNamesParam}&status=draft`,
        ),
      ]);
      const withAny = new Set(anyData.map((a) => a.ward));
      const withDraft = new Set(draftData.map((a) => a.ward));
      return {
        // Fully locked = has assignments but none are draft (all approved/published).
        // These are completely hidden from the dropdown.
        fullyLocked: [...withAny].filter((w) => !withDraft.has(w)),
        // Has draft = at least one draft assignment exists; shown as disabled option.
        hasDraft: [...withDraft],
      };
    },
    enabled:
      !!genForm.startDate &&
      !!genForm.facility &&
      facilityNurseIds.length > 0 &&
      facilityWardNames.length > 0,
  });
  const scheduledWardNames = wardScheduleData.fullyLocked;
  const draftScheduledWards = wardScheduleData.hasDraft;

  // Wards available for generation = those without fully-locked existing assignments.
  // Wards with draft schedules remain in the list but are shown as disabled options.
  const availableGenWards = useMemo(
    () => genWards.filter((w) => !scheduledWardNames.includes(w.name)),
    [genWards, scheduledWardNames],
  );

  // If the currently selected ward gets excluded (date changed or schedule exists), clear it.
  useEffect(() => {
    if (
      genForm.ward &&
      (scheduledWardNames.includes(genForm.ward) || draftScheduledWards.includes(genForm.ward))
    ) {
      setGenForm((f) => ({ ...f, ward: "" }));
    }
  }, [scheduledWardNames, draftScheduledWards, genForm.ward]);

  // Derive the dominant lock status for the FILTERED view only.
  // If the user has filtered to a specific ward, only that ward's assignments
  // determine the lock — so other wards (still in draft) remain editable.
  const windowLockStatus = useMemo(() => {
    const filteredIds = new Set(filteredNurses.map((n) => n.id));
    const relevant = assignments.filter((a) => filteredIds.has(a.nurse_id));
    if (relevant.some((a) => a.status === "published")) return "published" as const;
    if (relevant.some((a) => a.status === "cno_approved")) return "cno_approved" as const;
    if (relevant.some((a) => a.status === "submitted")) return "submitted" as const;
    return "draft" as const;
  }, [assignments, filteredNurses]);

  const isWindowLocked = windowLockStatus !== "draft";

  // True when the currently-selected unit has a nurse with draft-only
  // (not-yet-published) shifts — i.e. Generate was already clicked for a
  // new/unscheduled nurse — regardless of what the REST of the unit's
  // status is. Drives the edit-access panel's visibility once the unit has
  // moved past draft overall: matches the backend's own narrow exception in
  // routes/rota-edit-requests.js, so the option to request access only ever
  // shows when a request would actually be allowed to succeed.
  const unitHasNewStaffDraft = useMemo(() => {
    const filteredIds = new Set(filteredNurses.map((n) => n.id));
    const draftIds = new Set<string>();
    const publishedIds = new Set<string>();
    for (const a of assignments) {
      if (!filteredIds.has(a.nurse_id)) continue;
      if (a.status === "draft") draftIds.add(a.nurse_id);
      else if (a.status === "published") publishedIds.add(a.nurse_id);
    }
    for (const id of draftIds) if (!publishedIds.has(id)) return true;
    return false;
  }, [assignments, filteredNurses]);

  // Per-ward dominant status — used by the ward chip strip.
  // Only ward-specific nurses contribute (global heads, matrons, porters have ward = null
  // and would otherwise pollute every ward's status reading).
  const wardStatusMap = useMemo(() => {
    const nurseWardMap = new Map<string, string>();
    for (const n of nurses) {
      if (effectiveFacility && n.facility !== effectiveFacility) continue;
      const primaryWard = n.ward?.split("|")[0];
      if (
        primaryWard &&
        !isGlobalHead(n.role, n.facility) &&
        !isMatron(n.role, n.facility) &&
        !isPorterType(n.role, n.facility) &&
        !isInternType(n.role, n.facility)
      ) {
        nurseWardMap.set(n.id, primaryWard);
      }
    }
    const wardStatuses = new Map<string, string[]>();
    for (const a of assignments) {
      const ward = nurseWardMap.get(a.nurse_id);
      if (ward) {
        if (!wardStatuses.has(ward)) wardStatuses.set(ward, []);
        wardStatuses.get(ward)!.push(a.status);
      }
    }
    const map = new Map<string, string>();
    for (const w of facilityFilteredWards) {
      const statuses = wardStatuses.get(w.name) ?? [];
      if (statuses.length === 0) map.set(w.name, "none");
      else if (statuses.includes("published")) map.set(w.name, "published");
      else if (statuses.includes("cno_approved")) map.set(w.name, "cno_approved");
      else if (statuses.includes("submitted")) map.set(w.name, "submitted");
      else map.set(w.name, "draft");
    }
    return map;
  }, [facilityFilteredWards, assignments, nurses, effectiveFacility]);

  // First date each active staff member still needs shifts from this period:
  // the day after their last shift (never before today), or today / the period
  // start when they have none. Staff returned to the rota keep their shifts up
  // to the exit date, which may be later this month, so "has a shift from today"
  // would wrongly count them as scheduled. Absent = scheduled to the period end.
  const gapStartById = useMemo(() => {
    const result = new Map<string, string>();
    const end = ymd(endDate);
    const today = todayYmd();
    const from = today > ymd(startDate) ? today : ymd(startDate);
    if (from > end) return result;
    const last = new Map<string, string>();
    for (const a of assignments) {
      const d = a.shift_date.slice(0, 10);
      if (d > (last.get(a.nurse_id) ?? "")) last.set(a.nurse_id, d);
    }
    for (const n of nurses) {
      const l = last.get(n.id);
      if (l && l >= end) continue;
      if (!l) {
        result.set(n.id, from);
        continue;
      }
      const next = new Date(`${l}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      const nextYmd = next.toISOString().slice(0, 10);
      result.set(n.id, nextYmd > from ? nextYmd : from);
    }
    return result;
  }, [assignments, nurses, startDate, endDate]);
  const scheduledIds = useMemo(
    () => new Set(nurses.filter((n) => !gapStartById.has(n.id)).map((n) => n.id)),
    [nurses, gapStartById],
  );
  // Staff whose drafts all come after their reviewed shifts: new staff, or
  // returned staff whose new days follow the shifts kept up to their exit date.
  const draftTailIds = useMemo(() => {
    const lastReviewed = new Map<string, string>();
    const firstDraft = new Map<string, string>();
    for (const a of assignments) {
      const d = a.shift_date.slice(0, 10);
      if (a.status === "draft") {
        if (d < (firstDraft.get(a.nurse_id) ?? "9999")) firstDraft.set(a.nurse_id, d);
      } else if (d > (lastReviewed.get(a.nurse_id) ?? "")) lastReviewed.set(a.nurse_id, d);
    }
    return new Set(
      [...firstDraft].filter(([id, d]) => d > (lastReviewed.get(id) ?? "")).map(([id]) => id),
    );
  }, [assignments]);
  // Groups staff by the first date they need shifts from (one generation call each).
  const groupByGapStart = (ids: string[]) => {
    const groups = new Map<string, string[]>();
    for (const id of ids) {
      const from = gapStartById.get(id);
      if (from) groups.set(from, [...(groups.get(from) ?? []), id]);
    }
    return groups;
  };

  // Nurses in the selected ward with no shifts for the rest of the period —
  // i.e. newly added or returned staff that need their own schedule generated.
  const unscheduledWardNurses = useMemo(() => {
    if (!selectedWard || !canScheduleNewStaff || isLoading) return [];
    const assignedIds = scheduledIds;
    return nurses.filter(
      (n) =>
        n.facility === effectiveFacility &&
        !isGlobalHead(n.role, n.facility) &&
        !isMatron(n.role, n.facility) &&
        !isPorterType(n.role, n.facility) &&
        !isInternType(n.role, n.facility) &&
        parseWards(n.ward)[0] === selectedWard &&
        !assignedIds.has(n.id),
    );
  }, [selectedWard, canScheduleNewStaff, isLoading, scheduledIds, nurses, effectiveFacility]);

  // Nurses in the selected ward who have draft-only assignments. In published
  // units these can be published directly; in submitted/CNO-approved units they
  // are submitted into the normal review path.
  const newStaffWithDraft = useMemo(() => {
    if (!selectedWard) return [];
    return nurses.filter(
      (n) =>
        n.facility === effectiveFacility &&
        !isGlobalHead(n.role, n.facility) &&
        !isMatron(n.role, n.facility) &&
        !isPorterType(n.role, n.facility) &&
        !isInternType(n.role, n.facility) &&
        parseWards(n.ward)[0] === selectedWard &&
        draftTailIds.has(n.id),
    );
  }, [selectedWard, draftTailIds, nurses, effectiveFacility]);

  // Facility-wide role cards: Matron, Coverage Nurse, Porter, Nurse Intern.
  // Each card has a stable key and a count of staff in that group.
  const facilityWideCardGroups = useMemo(() => {
    const scoped = effectiveFacility
      ? nurses.filter((n) => n.facility === effectiveFacility)
      : nurses;
    const groups: { key: FacilityWideGroup; label: string; count: number }[] = [];
    const matronCount = scoped.filter((n) => isMatron(n.role, n.facility)).length;
    const headCount = scoped.filter((n) => isGlobalHead(n.role, n.facility)).length;
    const porterCount = scoped.filter((n) => isPorterType(n.role, n.facility)).length;
    const internCount = scoped.filter((n) => isInternType(n.role, n.facility)).length;
    if (matronCount > 0) groups.push({ key: "matron", label: "Matron", count: matronCount });
    if (headCount > 0) groups.push({ key: "head", label: "Coverage Nurse", count: headCount });
    if (porterCount > 0) groups.push({ key: "porter", label: "Porter", count: porterCount });
    if (internCount > 0) groups.push({ key: "intern", label: "Nurse Intern", count: internCount });
    return groups;
  }, [nurses, effectiveFacility]);

  // Dominant assignment status per facility-wide group for the current period.
  const facilityWideStatusMap = useMemo(() => {
    const statuses: Record<FacilityWideGroup, string[]> = {
      matron: [],
      head: [],
      porter: [],
      intern: [],
    };
    const nurseById = new Map(nurses.map((n) => [n.id, n]));
    for (const a of assignments) {
      const nurse = nurseById.get(a.nurse_id);
      if (!nurse) continue;
      if (effectiveFacility && nurse.facility !== effectiveFacility) continue;
      if (isMatron(nurse.role, nurse.facility)) statuses.matron.push(a.status);
      else if (isGlobalHead(nurse.role, nurse.facility)) statuses.head.push(a.status);
      else if (isPorterType(nurse.role, nurse.facility)) statuses.porter.push(a.status);
      else if (isInternType(nurse.role, nurse.facility)) statuses.intern.push(a.status);
    }
    const dominant = (s: string[]): string => {
      if (!s.length) return "none";
      if (s.includes("published")) return "published";
      if (s.includes("cno_approved")) return "cno_approved";
      if (s.includes("submitted")) return "submitted";
      return "draft";
    };
    return {
      matron: dominant(statuses.matron),
      head: dominant(statuses.head),
      porter: dominant(statuses.porter),
      intern: dominant(statuses.intern),
    } as Record<FacilityWideGroup, string>;
  }, [assignments, nurses, effectiveFacility]);

  // Per-group: facility-wide nurses who have zero assignments but belong to a
  // group/window that already has a rota context. This covers existing groups
  // and first-in-group cases like the first Porter added after other units were
  // already generated.
  const unscheduledFwMap = useMemo(() => {
    if (!canScheduleNewStaff || !effectiveFacility)
      return new Map<FacilityWideGroup, typeof nurses>();
    const assignedIds = scheduledIds;
    const fac = nurses.filter((n) => n.facility === effectiveFacility);
    const getGroup = (key: FacilityWideGroup) => {
      if (key === "matron") return fac.filter((n) => isMatron(n.role, n.facility));
      if (key === "head") return fac.filter((n) => isGlobalHead(n.role, n.facility));
      if (key === "porter") return fac.filter((n) => isPorterType(n.role, n.facility));
      return fac.filter((n) => isInternType(n.role, n.facility));
    };
    const result = new Map<FacilityWideGroup, typeof nurses>();
    for (const key of ["matron", "head", "porter", "intern"] as FacilityWideGroup[]) {
      if (facilityWideStatusMap[key] !== "none" || facilityHasCurrentSchedule) {
        const unscheduled = getGroup(key).filter((n) => !assignedIds.has(n.id));
        if (unscheduled.length) result.set(key, unscheduled);
      }
    }
    return result;
  }, [
    canScheduleNewStaff,
    effectiveFacility,
    scheduledIds,
    nurses,
    facilityWideStatusMap,
    facilityHasCurrentSchedule,
  ]);

  // Per-group: facility-wide nurses who have only draft assignments in this
  // period. For published groups these can be published directly; for submitted
  // or CNO-approved groups they can be moved into review.
  const draftOnlyFwMap = useMemo(() => {
    if (!canScheduleNewStaff || !effectiveFacility)
      return new Map<FacilityWideGroup, typeof nurses>();
    const fac = nurses.filter((n) => n.facility === effectiveFacility);
    const getGroup = (key: FacilityWideGroup) => {
      if (key === "matron") return fac.filter((n) => isMatron(n.role, n.facility));
      if (key === "head") return fac.filter((n) => isGlobalHead(n.role, n.facility));
      if (key === "porter") return fac.filter((n) => isPorterType(n.role, n.facility));
      return fac.filter((n) => isInternType(n.role, n.facility));
    };
    const result = new Map<FacilityWideGroup, typeof nurses>();
    for (const key of ["matron", "head", "porter", "intern"] as FacilityWideGroup[]) {
      if (facilityWideStatusMap[key] !== "none") {
        const draftOnly = getGroup(key).filter((n) => draftTailIds.has(n.id));
        if (draftOnly.length) result.set(key, draftOnly);
      }
    }
    return result;
  }, [canScheduleNewStaff, effectiveFacility, draftTailIds, nurses, facilityWideStatusMap]);

  // ── Actions ───────────────────────────────────────────────────────────────
  function openGenDialog() {
    setGenForm({
      startDate: ymd(startDate),
      facility: effectiveFacility,
      ward: selectedWard,
    });
    setGenPendingLeaves([]);
    setGenOpen(true);
  }

  function openFwDialog(key: FacilityWideGroup) {
    setFwRoleGroup(key);
    setFwStartDate(ymd(startDate));
    setFwRotateInterns(true);
    setFwDialogOpen(true);
  }

  // Saved scheduling rules (Scheduling page) replace the built-in generator from
  // the first rota period after they were saved; the server builds those drafts.
  // Only Lagoon has the built-in generator: other hospitals always generate on
  // the server, which asks for the facility's rules when none are saved.
  async function usesSavedRules(facility: string) {
    const rules = await api
      .get<{
        configured: boolean;
        builtInAllowed?: boolean;
      }>(`/scheduling/rota-rules?facility=${encodeURIComponent(facility)}&date=${ymd(startDate)}`)
      .catch(() => ({ configured: false, builtInAllowed: true }));
    return rules.configured || rules.builtInAllowed === false;
  }

  async function generateWithSavedRules(
    body: {
      facility: string;
      ward?: string;
      group?: FacilityWideGroup;
      nurseIds?: string[];
      fromDate?: string;
    },
    label: string,
  ) {
    setBusy(true);
    try {
      const result = await api.post<{ written: number; issues?: string[] }>(
        "/scheduling/rota-generate",
        { ...body, startDate: ymd(startDate) },
      );
      const issues = result.issues?.length ?? 0;
      await logAudit(
        "Generated rota draft with saved scheduling rules",
        `${label} · ${ymd(startDate)} → ${ymd(endDate)} · ${result.written} cells`,
      );
      toast.success(
        `${periodLabel} draft generated for ${label} with the saved scheduling rules${
          issues
            ? ` · ${issues} staffing issue${issues === 1 ? "" : "s"}, shown in Approvals and on printouts`
            : ""
        }`,
        { duration: 8000 },
      );
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to generate");
    } finally {
      await qc.refetchQueries({ queryKey: ["assignments"] });
      qc.invalidateQueries({ queryKey: ["nurses"] });
      setBusy(false);
    }
  }

  async function handleGenerate() {
    if (!genForm.facility) {
      toast.error("Select a facility");
      return;
    }
    if (!genForm.ward) {
      toast.error("Select a ward");
      return;
    }

    const genStart = new Date(genForm.startDate + "T00:00:00");
    const genEnd = new Date(endDate);
    const genDays = Math.round((genEnd.getTime() - genStart.getTime()) / 86_400_000) + 1;

    // Force-refresh nurse, ward, and leave data before building any scheduling inputs.
    // The nurses query caches for 10 minutes and leave caches for 5 minutes, so without
    // this a ward reassignment or an approved leave would be silently ignored.
    await Promise.all([
      qc.refetchQueries({ queryKey: ["nurses"] }),
      qc.refetchQueries({ queryKey: ["gen-wards", genForm.facility] }),
      qc.refetchQueries({ queryKey: ["leave"] }),
    ]);
    const nurses = qc.getQueryData<NurseInput[]>(["nurses"]) ?? [];
    const genWards = qc.getQueryData<WardInput[]>(["gen-wards", genForm.facility]) ?? [];
    const freshLeave = qc.getQueryData<LeaveInput[]>(["leave"]) ?? leave;

    setGenPendingLeaves([]);

    const facilityNurses = nurses.filter((n) => n.facility === genForm.facility);

    // Ward nurses: regular nurses + NAs + NA-Day + senior nurses for the selected ward.
    // Facility-wide roles (matrons, coverage nurses, porters, interns) are now scheduled
    // independently via their own cards — never included in a ward run.
    let wardNurses = facilityNurses.filter(
      (n) =>
        !isGlobalHead(n.role, n.facility) &&
        !isMatron(n.role, n.facility) &&
        !isInternType(n.role, n.facility) &&
        !isPorterType(n.role, n.facility),
    );
    wardNurses = wardNurses.filter((n) => parseWards(n.ward)[0] === genForm.ward);

    if (!wardNurses.length) {
      toast.error(`No staff assigned to ward "${genForm.ward}"`);
      return;
    }

    // Pre-flight: block generation when any nurse in THIS WARD has a Pending leave
    // request overlapping the period. Check only ward nurses, not the whole facility.
    const wardIds = wardNurses.map((n) => n.id).filter(Boolean);
    if (wardIds.length > 0) {
      const pending = await api
        .get<{ nurse_name: string; from_date: string; to_date: string }[]>(
          `/leave-requests?status=Pending&nurse_ids=${wardIds.join(",")}&from_date_lte=${ymd(genEnd)}&to_date_gte=${ymd(genStart)}`,
        )
        .catch(() => []);
      if (pending.length > 0) {
        setGenPendingLeaves(
          pending.map((l) => ({ name: l.nurse_name, from: l.from_date, to: l.to_date })),
        );
        setBusy(false);
        return;
      }
    }

    // Block regeneration if this ward's schedule is already in the approval pipeline.
    const inApprovalRows = await api
      .get<{ status: string }[]>(
        `/shift-assignments?nurse_ids=${wardIds.join(",")}&from=${ymd(genStart)}&to=${ymd(genEnd)}&status_in=submitted,cno_approved&limit=1`,
      )
      .catch(() => []);
    if (inApprovalRows?.length) {
      toast.error(
        `"${genForm.ward}" is in the approval process. Return it to draft from the Approvals page before regenerating.`,
        { duration: 8000 },
      );
      return;
    }

    if (await usesSavedRules(genForm.facility)) {
      setGenOpen(false);
      await generateWithSavedRules(
        { facility: genForm.facility, ward: genForm.ward },
        `${genForm.facility} / ${genForm.ward}`,
      );
      return;
    }

    // ── Period offset (epoch) ────────────────────────────────────────────────
    let periodOffset = 0;
    {
      const facilityIds = facilityNurses.map((n) => n.id);
      if (facilityIds.length > 0) {
        const dayBefore = new Date(genStart);
        dayBefore.setDate(dayBefore.getDate() - 1);
        const epochRows = await api
          .get<{ shift_date: string }[]>(
            `/shift-assignments?nurse_ids=${facilityIds.join(",")}&to=${ymd(dayBefore)}&limit=1`,
          )
          .catch(() => []);
        if (epochRows[0]?.shift_date) {
          const epochDate = new Date(epochRows[0].shift_date.slice(0, 10) + "T00:00:00");
          periodOffset = Math.round(
            (genStart.getTime() - epochDate.getTime()) / (24 * 60 * 60 * 1000),
          );
        }
      }
    }

    let previousAssignments: { nurse_id: string; shift_date: string; shift: ShiftCode }[] = [];
    if (periodOffset > 0) {
      const facilityIds = facilityNurses.map((n) => n.id);
      if (facilityIds.length > 0) {
        const prevTo = new Date(genStart);
        prevTo.setDate(prevTo.getDate() - 1);
        const prevFrom = new Date(genStart);
        prevFrom.setDate(prevFrom.getDate() - 5);
        previousAssignments = await api
          .get<{ nurse_id: string; shift_date: string; shift: ShiftCode }[]>(
            `/shift-assignments?nurse_ids=${facilityIds.join(",")}&from=${ymd(prevFrom)}&to=${ymd(prevTo)}`,
          )
          .catch(() => []);
      }
    }

    setGenOpen(false);
    setBusy(true);
    try {
      const facilityWards = genWards.filter(
        (w) => w.name === genForm.ward && (!w.facility || w.facility === genForm.facility),
      );

      const {
        assignments: draft,
        violations,
        extraShifts: genExtra,
      } = generateSchedule({
        nurses: wardNurses,
        wards: facilityWards,
        leave: freshLeave,
        startDate: genStart,
        days: genDays,
        facility: genForm.facility,
        periodOffset,
        previousAssignments,
      });

      // Safety-rule check: if the ward's minimums cannot be met with the
      // current staff, show a warning but still save the schedule.
      // With the strict 4M→4OFF→4N→4OFF cycle only ¼ of nurses are on M/N
      // at any one time, so high minimums can only be met with a large enough
      // roster — blocking generation entirely would prevent saving the rota.
      if (violations.length > 0) {
        const summary = summariseViolations(violations);
        const lines = summary.map(
          (v) =>
            `• ${v.ward} — ${v.shift === "M" ? "Morning" : "Night"} ${v.role}: need ${v.required}, have ${v.actual}`,
        );
        toast.warning(
          `Schedule saved — some ward minimums could not be fully met (not enough available staff):\n${lines.join("\n")}`,
          { duration: 8000 },
        );
        // Do NOT return — continue saving the draft
      }

      const scheduledIds = wardNurses.map((n) => n.id);
      for (let i = 0; i < scheduledIds.length; i += 200) {
        await api.del(
          `/shift-assignments?nurse_ids=${scheduledIds.slice(i, i + 200).join(",")}&from=${ymd(genStart)}&to=${ymd(genEnd)}&neq_status=published`,
        );
      }

      const publishedKeys = new Set<string>();
      const pubRows = await api
        .get<{ nurse_id: string; shift_date: string }[]>(
          `/shift-assignments?from=${ymd(genStart)}&to=${ymd(genEnd)}&status=published`,
        )
        .catch(() => []);
      pubRows.forEach((r) => publishedKeys.add(`${r.nurse_id}|${r.shift_date.slice(0, 10)}`));

      const rows = draft
        .filter((d) => !publishedKeys.has(`${d.nurse_id}|${d.shift_date}`))
        .map((d) => ({ ...d, status: "draft" as const }));

      for (let i = 0; i < rows.length; i += 500) {
        await api.post("/shift-assignments/upsert", rows.slice(i, i + 500));
      }

      await logAudit(
        "Generated rota draft",
        `${genForm.facility} / ${genForm.ward} · ${ymd(genStart)} → ${ymd(genEnd)}`,
      );

      setExtraShifts(genExtra);
      toast.success(`${periodLabel} draft generated for ${genForm.facility} / ${genForm.ward}`);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to generate");
    } finally {
      // Force-refresh assignments and wait for the data to land before lifting
      //    the busy overlay.  Three reasons this is the right tool:
      //    • prefetchQuery skips the fetch when data is already in cache (even
      //      stale data from a pre-generation empty fetch within the staleTime window)
      //    • invalidateQueries fires the refetch but doesn't await it, so setBusy(false)
      //      runs before the data arrives and the grid flickers empty
      //    • refetchQueries + await keeps the overlay on-screen until the API responds,
      //      then the grid renders fully populated on the first visible frame
      //    Concurrent users are safe: each browser has its own independent cache;
      //    per-row DB upserts mean simultaneous writes to different wards never conflict.
      await qc.refetchQueries({ queryKey: ["assignments"] });

      // Refresh nurse list (intern ward reassignments).
      qc.invalidateQueries({ queryKey: ["nurses"] });
      setBusy(false);
    }
  }

  async function handleClear() {
    if (!selectedWard || isNaN(startDate.getTime())) return;
    if (
      !confirm(
        `Clear draft shifts for ${selectedWard} in ${periodLabel}?\n\nShifts already submitted for approval, approved, or published will NOT be affected.`,
      )
    )
      return;
    setBusy(true);
    try {
      const facilityNurseList = nurses.filter((n) => n.facility === effectiveFacility);
      // Clear ward nurses + NA-Day for this ward; facility-wide cards clear themselves.
      const wardNurseIds = facilityNurseList
        .filter(
          (n) =>
            !isGlobalHead(n.role, n.facility) &&
            !isMatron(n.role, n.facility) &&
            !isPorterType(n.role, n.facility) &&
            !isInternType(n.role, n.facility) &&
            parseWards(n.ward)[0] === selectedWard,
        )
        .map((n) => n.id);

      const BATCH = 200;
      for (let i = 0; i < wardNurseIds.length; i += BATCH) {
        await api.del(
          `/shift-assignments?nurse_ids=${wardNurseIds.slice(i, i + BATCH).join(",")}&from=${ymd(startDate)}&to=${ymd(endDate)}&status=draft`,
        );
      }
      setExtraShifts([]);
      toast.success(`Draft shifts cleared for ${selectedWard}`);
      await logAudit(
        "Cleared draft shifts",
        `${selectedWard} · ${ymd(startDate)} → ${ymd(endDate)}`,
      );
      qc.invalidateQueries({ queryKey: ["assignments"] });
      window.location.reload();
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to clear draft");
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitRota() {
    setBusy(true);
    // Submit only the currently filtered nurses so that selecting "IP Ward" and
    // clicking Submit does not also submit ICU, NICU, etc. in the same period.
    // Coverage nurses (isGlobalHead) always pass the ward filter and are included.
    const ids = filteredNurses.map((n) => n.id);
    const BATCH = 200;
    for (let i = 0; i < ids.length; i += BATCH) {
      await api
        .patch(
          `/shift-assignments?nurse_ids=${ids.slice(i, i + BATCH).join(",")}&shift_date_from=${ymd(startDate)}&shift_date_to=${ymd(endDate)}&status=draft`,
          { status: "submitted" },
        )
        .catch((e: unknown) => {
          setBusy(false);
          toast.error(e instanceof Error ? e.message : "Failed to submit");
          throw e;
        });
    }

    setBusy(false);
    await logAudit(
      "Submitted rota for approval",
      `${ymd(startDate)} → ${ymd(endDate)} (${selectedWard || effectiveFacility || "all wards"})`,
    );
    api
      .post("/rota-transitions", {
        facility: effectiveFacility,
        ward: selectedWard || null,
        role_group: null,
        period_start: ymd(startDate),
        period_end: ymd(endDate),
        status: "submitted",
        actor_id: user?.id,
        actor_name: user?.email ?? null,
      })
      .catch(() => {});
    toast.success(`Submitted for ${rotaApprover} review`);
    qc.invalidateQueries({ queryKey: ["assignments"] });
    qc.invalidateQueries({ queryKey: ["approvals"] });
  }

  // Generate a schedule from today to end-of-period for nurses in the selected ward
  // who have no assignments yet — new staff or reactivated staff.
  async function handleGenerateForUnscheduled() {
    if (!effectiveFacility || !selectedWard || !canScheduleNewStaff) return;
    if (!unscheduledWardNurses.length) return;

    const today = todayYmd();
    const periodEnd = ymd(endDate);

    const facilityNurses = nurses.filter((n) => n.facility === effectiveFacility);
    const allWardNurses = facilityNurses.filter(
      (n) =>
        !isGlobalHead(n.role, n.facility) &&
        !isMatron(n.role, n.facility) &&
        !isInternType(n.role, n.facility) &&
        !isPorterType(n.role, n.facility) &&
        parseWards(n.ward)[0] === selectedWard,
    );

    if (!allWardNurses.length) return;

    if (await usesSavedRules(effectiveFacility)) {
      for (const [fromDate, nurseIds] of groupByGapStart(unscheduledWardNurses.map((n) => n.id)))
        await generateWithSavedRules(
          { facility: effectiveFacility, nurseIds, fromDate },
          unscheduledWardNurses
            .filter((n) => nurseIds.includes(n.id))
            .map((n) => n.name)
            .join(", "),
        );
      return;
    }

    setBusy(true);
    try {
      // Compute period offset the same way handleGenerate does
      let periodOffset = 0;
      const facilityIds = facilityNurses.map((n) => n.id);
      if (facilityIds.length > 0) {
        const dayBefore = new Date(startDate);
        dayBefore.setDate(dayBefore.getDate() - 1);
        const epochRows = await api
          .get<{ shift_date: string }[]>(
            `/shift-assignments?nurse_ids=${facilityIds.join(",")}&to=${ymd(dayBefore)}&limit=1`,
          )
          .catch(() => []);
        if (epochRows[0]?.shift_date) {
          const epochDate = new Date(epochRows[0].shift_date.slice(0, 10) + "T00:00:00");
          periodOffset = Math.round(
            (startDate.getTime() - epochDate.getTime()) / (24 * 60 * 60 * 1000),
          );
        }
      }

      let previousAssignments: { nurse_id: string; shift_date: string; shift: ShiftCode }[] = [];
      if (periodOffset > 0 && facilityIds.length > 0) {
        const prevTo = new Date(startDate);
        prevTo.setDate(prevTo.getDate() - 1);
        const prevFrom = new Date(startDate);
        prevFrom.setDate(prevFrom.getDate() - 5);
        previousAssignments = await api
          .get<{ nurse_id: string; shift_date: string; shift: ShiftCode }[]>(
            `/shift-assignments?nurse_ids=${facilityIds.join(",")}&from=${ymd(prevFrom)}&to=${ymd(prevTo)}`,
          )
          .catch(() => []);
      }

      const wardDef = facilityFilteredWards.filter(
        (w) => w.name === selectedWard && (!w.facility || w.facility === effectiveFacility),
      );

      const { assignments: draft } = generateSchedule({
        nurses: allWardNurses,
        wards: wardDef,
        leave,
        startDate,
        days: periodDays,
        facility: effectiveFacility,
        periodOffset,
        previousAssignments,
      });

      const targetIds = new Set(unscheduledWardNurses.map((n) => n.id));

      // Only keep generated assignments for the target nurses, from today onward
      // and never beyond the period end (hard cap prevents off-by-one overshoot).
      const targetDraft = draft.filter(
        (d) =>
          targetIds.has(d.nurse_id) &&
          d.shift_date >= (gapStartById.get(d.nurse_id) ?? "9999-12-31") &&
          d.shift_date <= periodEnd,
      );

      // Clear any stale draft assignments for target nurses in the remaining window
      const targetIdList = Array.from(targetIds);
      // Clear stale drafts only from each nurse's first open date, keeping the
      // shifts a returned nurse still has up to their exit date.
      for (const [from, ids] of groupByGapStart(targetIdList)) {
        for (let i = 0; i < ids.length; i += 100) {
          await api
            .del(
              `/shift-assignments?nurse_ids=${ids.slice(i, i + 100).join(",")}&from=${from}&to=${periodEnd}&neq_status=published`,
            )
            .catch(() => {});
        }
      }

      // Skip any published slots
      const pubRows = await api
        .get<{ nurse_id: string; shift_date: string }[]>(
          `/shift-assignments?from=${today}&to=${periodEnd}&status=published`,
        )
        .catch(() => []);
      const publishedKeys = new Set(
        pubRows.map((r) => `${r.nurse_id}|${r.shift_date.slice(0, 10)}`),
      );

      const toInsert = targetDraft
        .filter((d) => !publishedKeys.has(`${d.nurse_id}|${d.shift_date}`))
        .map((d) => ({ ...d, status: "draft" as const }));

      for (let i = 0; i < toInsert.length; i += 500) {
        await api.post("/shift-assignments/new-staff-upsert", toInsert.slice(i, i + 500));
      }

      const names = unscheduledWardNurses.map((n) => n.name).join(", ");
      await logAudit(
        "Generated draft schedule for new/reactivated staff",
        `${selectedWard} · ${today} → ${periodEnd} (${names})`,
      );

      qc.invalidateQueries({ queryKey: ["assignments"] });
      toast.success(`Draft generated for ${names} — review, edit if needed, then submit`);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to generate");
    } finally {
      setBusy(false);
    }
  }

  // Directly publishes draft assignments for new/reactivated staff in an
  // already-published ward — bypasses the approval chain since the ward is
  // already approved and this only adds staff who weren't part of the original schedule.
  async function handlePublishNewStaff() {
    if (!newStaffWithDraft.length) return;
    setBusy(true);
    try {
      const nurseIds = new Set(newStaffWithDraft.map((n) => n.id));
      const draftAssignments = assignments.filter(
        (a) => a.status === "draft" && nurseIds.has(a.nurse_id),
      );
      await api.post(
        "/shift-assignments/new-staff-upsert",
        draftAssignments.map((a) => ({ ...a, status: "published" as const })),
      );
      const names = newStaffWithDraft.map((n) => n.name).join(", ");
      await logAudit(
        "Published draft schedule for new/reactivated staff to existing rota",
        `${selectedWard} · (${names})`,
      );
      qc.invalidateQueries({ queryKey: ["assignments"] });
      qc.invalidateQueries({ queryKey: ["approvals"] });
      toast.success(`Published to rota for ${names}`);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to publish");
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateForUnscheduledFw(
    key: FacilityWideGroup,
    targetNurses: (typeof nurses)[number][],
  ) {
    if (!effectiveFacility || !canScheduleNewStaff || !targetNurses.length) return;
    if (await usesSavedRules(effectiveFacility)) {
      for (const [fromDate, nurseIds] of groupByGapStart(targetNurses.map((n) => n.id)))
        await generateWithSavedRules(
          { facility: effectiveFacility, nurseIds, fromDate },
          targetNurses
            .filter((n) => nurseIds.includes(n.id))
            .map((n) => n.name)
            .join(", "),
        );
      return;
    }
    setBusy(true);
    try {
      const today = todayYmd();
      const periodEnd = ymd(endDate);
      // Use the period's startDate (outer scope) — NOT today — so generateSchedule
      // produces exactly one period of assignments starting at the period boundary.
      // We then filter down to >= today for the target nurses. Using today here
      // would shift the window forward past periodEnd.

      const fac = nurses.filter((n) => n.facility === effectiveFacility);
      const getGroup = (k: FacilityWideGroup) => {
        if (k === "matron") return fac.filter((n) => isMatron(n.role, n.facility));
        if (k === "head") return fac.filter((n) => isGlobalHead(n.role, n.facility));
        if (k === "porter") return fac.filter((n) => isPorterType(n.role, n.facility));
        return fac.filter((n) => isInternType(n.role, n.facility));
      };
      const allGroupNurses = getGroup(key);
      const facilityIds = fac.map((n) => n.id);

      let periodOffset = 0;
      if (facilityIds.length > 0) {
        const dayBefore = new Date(startDate);
        dayBefore.setDate(dayBefore.getDate() - 1);
        const epochRows = await api
          .get<{ shift_date: string }[]>(
            `/shift-assignments?nurse_ids=${facilityIds.join(",")}&to=${ymd(dayBefore)}&limit=1`,
          )
          .catch(() => []);
        if (epochRows[0]?.shift_date) {
          const epochDate = new Date(epochRows[0].shift_date.slice(0, 10) + "T00:00:00");
          periodOffset = Math.round(
            (startDate.getTime() - epochDate.getTime()) / (24 * 60 * 60 * 1000),
          );
        }
      }

      let previousAssignments: { nurse_id: string; shift_date: string; shift: ShiftCode }[] = [];
      if (periodOffset > 0 && facilityIds.length > 0) {
        const prevTo = new Date(startDate);
        prevTo.setDate(prevTo.getDate() - 1);
        const prevFrom = new Date(startDate);
        prevFrom.setDate(prevFrom.getDate() - 5);
        previousAssignments = await api
          .get<{ nurse_id: string; shift_date: string; shift: ShiftCode }[]>(
            `/shift-assignments?nurse_ids=${facilityIds.join(",")}&from=${ymd(prevFrom)}&to=${ymd(prevTo)}`,
          )
          .catch(() => []);
      }

      const { assignments: draft } = generateSchedule({
        nurses: allGroupNurses,
        wards: facilityFilteredWards.filter((w) => !w.facility || w.facility === effectiveFacility),
        leave,
        startDate, // period start (outer scope), not today
        days: periodDays,
        facility: effectiveFacility,
        periodOffset,
        previousAssignments,
      });

      const targetIds = new Set(targetNurses.map((n) => n.id));
      // Cap at periodEnd — never generate beyond the current schedule window.
      const targetDraft = draft.filter(
        (d) =>
          targetIds.has(d.nurse_id) &&
          d.shift_date >= (gapStartById.get(d.nurse_id) ?? "9999-12-31") &&
          d.shift_date <= periodEnd,
      );

      const targetIdList = Array.from(targetIds);
      // Clear stale drafts only from each nurse's first open date, keeping the
      // shifts a returned nurse still has up to their exit date.
      for (const [from, ids] of groupByGapStart(targetIdList)) {
        for (let i = 0; i < ids.length; i += 100) {
          await api
            .del(
              `/shift-assignments?nurse_ids=${ids.slice(i, i + 100).join(",")}&from=${from}&to=${periodEnd}&neq_status=published`,
            )
            .catch(() => {});
        }
      }

      const pubRows = await api
        .get<{ nurse_id: string; shift_date: string }[]>(
          `/shift-assignments?from=${today}&to=${periodEnd}&status=published`,
        )
        .catch(() => []);
      const publishedKeys = new Set(
        pubRows.map((r) => `${r.nurse_id}|${r.shift_date.slice(0, 10)}`),
      );

      const toInsert = targetDraft
        .filter((d) => !publishedKeys.has(`${d.nurse_id}|${d.shift_date}`))
        .map((d) => ({ ...d, status: "draft" as const }));
      for (let i = 0; i < toInsert.length; i += 500) {
        await api.post("/shift-assignments/new-staff-upsert", toInsert.slice(i, i + 500));
      }

      const names = targetNurses.map((n) => n.name).join(", ");
      await logAudit(
        "Generated draft for new/reactivated facility-wide staff",
        `${key} · ${today} → ${periodEnd} (${names})`,
      );
      qc.invalidateQueries({ queryKey: ["assignments"] });
      toast.success(`Draft generated for ${names} — review, edit if needed, then submit`);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to generate");
    } finally {
      setBusy(false);
    }
  }

  async function handlePublishNewFwStaff(targetNurses: (typeof nurses)[number][]) {
    if (!targetNurses.length) return;
    setBusy(true);
    try {
      const nurseIds = new Set(targetNurses.map((n) => n.id));
      const draftAssignments = assignments.filter(
        (a) => a.status === "draft" && nurseIds.has(a.nurse_id),
      );
      await api.post(
        "/shift-assignments/new-staff-upsert",
        draftAssignments.map((a) => ({ ...a, status: "published" as const })),
      );
      const names = targetNurses.map((n) => n.name).join(", ");
      await logAudit(
        "Published draft for new/reactivated facility-wide staff to existing rota",
        `(${names})`,
      );
      qc.invalidateQueries({ queryKey: ["assignments"] });
      qc.invalidateQueries({ queryKey: ["approvals"] });
      toast.success(`Published to rota for ${names}`);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to publish");
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateFacilityWide() {
    if (!fwRoleGroup || !effectiveFacility) return;

    const genStart = new Date(fwStartDate + "T00:00:00");
    const genEnd = new Date(endDate);
    const genDays = Math.round((genEnd.getTime() - genStart.getTime()) / 86_400_000) + 1;

    await Promise.all([
      qc.refetchQueries({ queryKey: ["nurses"] }),
      qc.refetchQueries({ queryKey: ["wards-by-facility", effectiveFacility] }),
      qc.refetchQueries({ queryKey: ["leave"] }),
    ]);
    const freshNurses = qc.getQueryData<NurseInput[]>(["nurses"]) ?? [];
    const freshWards = qc.getQueryData<WardInput[]>(["wards-by-facility", effectiveFacility]) ?? [];
    const freshLeavefw = qc.getQueryData<LeaveInput[]>(["leave"]) ?? leave;

    const facilityNurses = freshNurses.filter((n) => n.facility === effectiveFacility);
    const getGroup = (key: FacilityWideGroup) => {
      if (key === "matron") return facilityNurses.filter((n) => isMatron(n.role, n.facility));
      if (key === "head") return facilityNurses.filter((n) => isGlobalHead(n.role, n.facility));
      if (key === "porter") return facilityNurses.filter((n) => isPorterType(n.role, n.facility));
      return facilityNurses.filter((n) => isInternType(n.role, n.facility));
    };
    let targetNurses = getGroup(fwRoleGroup);

    if (!targetNurses.length) {
      toast.error(`No ${fwRoleGroup} staff found for ${effectiveFacility}`);
      return;
    }

    // Pre-flight: block generation when any nurse in THIS GROUP has a Pending leave
    // request overlapping the period.
    setFwPendingLeaves([]);
    const groupIds = targetNurses.map((n) => n.id).filter(Boolean);
    if (groupIds.length > 0) {
      const pending = await api
        .get<{ nurse_name: string; from_date: string; to_date: string }[]>(
          `/leave-requests?status=Pending&nurse_ids=${groupIds.join(",")}&from_date_lte=${ymd(genEnd)}&to_date_gte=${ymd(genStart)}`,
        )
        .catch(() => []);
      if (pending.length > 0) {
        setFwPendingLeaves(
          pending.map((l) => ({ name: l.nurse_name, from: l.from_date, to: l.to_date })),
        );
        setBusy(false);
        return;
      }
    }

    const inApprovalRows = await api
      .get<{ status: string }[]>(
        `/shift-assignments?nurse_ids=${targetNurses.map((n) => n.id).join(",")}&from=${ymd(genStart)}&to=${ymd(genEnd)}&status_in=submitted,cno_approved&limit=1`,
      )
      .catch(() => []);
    if (inApprovalRows?.length) {
      toast.error(
        `This schedule is in the approval process. Return it to draft from the Approvals page first.`,
        { duration: 6000 },
      );
      return;
    }

    // Period offset for cycle-phase continuity
    let periodOffset = 0;
    const facilityIds = facilityNurses.map((n) => n.id);
    if (facilityIds.length > 0) {
      const dayBefore = new Date(genStart);
      dayBefore.setDate(dayBefore.getDate() - 1);
      const epochRows = await api
        .get<{ shift_date: string }[]>(
          `/shift-assignments?nurse_ids=${facilityIds.join(",")}&to=${ymd(dayBefore)}&limit=1`,
        )
        .catch(() => []);
      if (epochRows[0]?.shift_date) {
        const epochDate = new Date(epochRows[0].shift_date.slice(0, 10) + "T00:00:00");
        periodOffset = Math.round(
          (genStart.getTime() - epochDate.getTime()) / (24 * 60 * 60 * 1000),
        );
      }
    }

    let previousAssignments: { nurse_id: string; shift_date: string; shift: ShiftCode }[] = [];
    if (periodOffset > 0 && facilityIds.length > 0) {
      const prevTo = new Date(genStart);
      prevTo.setDate(prevTo.getDate() - 1);
      const prevFrom = new Date(genStart);
      prevFrom.setDate(prevFrom.getDate() - 5);
      previousAssignments = await api
        .get<{ nurse_id: string; shift_date: string; shift: ShiftCode }[]>(
          `/shift-assignments?nurse_ids=${facilityIds.join(",")}&from=${ymd(prevFrom)}&to=${ymd(prevTo)}`,
        )
        .catch(() => []);
    }

    // Intern rotation
    if (
      fwRoleGroup === "intern" &&
      fwRotateInterns &&
      targetNurses.length > 0 &&
      !internsAreScheduled
    ) {
      const wardNames = freshWards.map((w) => w.name);
      if (wardNames.length > 0) {
        const sorted = [...targetNurses].sort((a, b) => a.name.localeCompare(b.name));
        // Rota periods are calendar months, so count elapsed periods in months.
        const periodNumber = Math.round(periodOffset / (365.25 / 12));
        const nextBase = periodNumber % wardNames.length;
        targetNurses = sorted.map((n, idx) => ({
          ...n,
          ward: wardNames[(nextBase + idx) % wardNames.length],
        }));
        try {
          await Promise.all(
            targetNurses.map((n) => api.patch(`/nurses/${n.id}`, { ward: n.ward })),
          );
        } catch (e: unknown) {
          toast.error(e instanceof Error ? e.message : "Failed to rotate intern ward assignments");
          return;
        }
      }
    }

    if (await usesSavedRules(effectiveFacility)) {
      setFwDialogOpen(false);
      const groupLabels: Record<FacilityWideGroup, string> = {
        matron: "Matron",
        head: "Coverage Nurse",
        porter: "Porter",
        intern: "Nurse Intern",
      };
      await generateWithSavedRules(
        { facility: effectiveFacility, group: fwRoleGroup },
        `${effectiveFacility} / ${groupLabels[fwRoleGroup]}`,
      );
      return;
    }

    setFwDialogOpen(false);
    setBusy(true);
    try {
      const {
        assignments: draft,
        violations,
        extraShifts: genExtra,
      } = generateSchedule({
        nurses: targetNurses,
        wards: freshWards.filter((w) => !w.facility || w.facility === effectiveFacility),
        leave: freshLeavefw,
        startDate: genStart,
        days: genDays,
        facility: effectiveFacility,
        periodOffset,
        previousAssignments,
      });

      if (violations.length > 0) {
        const summary = summariseViolations(violations);
        const lines = summary.map(
          (v) =>
            `• ${v.ward} — ${v.shift === "M" ? "Morning" : "Night"} ${v.role}: need ${v.required}, have ${v.actual}`,
        );
        toast.warning(
          `Schedule saved — some minimums could not be fully met:\n${lines.join("\n")}`,
          { duration: 8000 },
        );
      }

      const scheduledIds = targetNurses.map((n) => n.id);
      for (let i = 0; i < scheduledIds.length; i += 200) {
        await api.del(
          `/shift-assignments?nurse_ids=${scheduledIds.slice(i, i + 200).join(",")}&from=${ymd(genStart)}&to=${ymd(genEnd)}&neq_status=published`,
        );
      }

      const pubRows = await api
        .get<{ nurse_id: string; shift_date: string }[]>(
          `/shift-assignments?from=${ymd(genStart)}&to=${ymd(genEnd)}&status=published`,
        )
        .catch(() => []);
      const publishedKeys = new Set(
        pubRows.map((r) => `${r.nurse_id}|${r.shift_date.slice(0, 10)}`),
      );

      const rows = draft
        .filter((d) => !publishedKeys.has(`${d.nurse_id}|${d.shift_date}`))
        .map((d) => ({ ...d, status: "draft" as const }));
      for (let i = 0; i < rows.length; i += 500) {
        await api.post("/shift-assignments/upsert", rows.slice(i, i + 500));
      }

      const labels: Record<FacilityWideGroup, string> = {
        matron: "Matron",
        head: "Coverage Nurse",
        porter: "Porter",
        intern: "Nurse Intern",
      };
      setExtraShifts((prev) => [
        ...prev.filter((e) => !new Set(scheduledIds).has(e.nurseId)),
        ...genExtra,
      ]);
      await logAudit(
        "Generated facility-wide rota draft",
        `${labels[fwRoleGroup]} · ${effectiveFacility} · ${ymd(genStart)} → ${ymd(genEnd)}`,
      );
      toast.success(`${periodLabel} draft generated for ${labels[fwRoleGroup]}`);
      if (fwRoleGroup === "intern") qc.invalidateQueries({ queryKey: ["nurses"] });
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to generate");
    } finally {
      await qc.refetchQueries({ queryKey: ["assignments"] });
      setBusy(false);
    }
  }

  async function handleClearFacilityWide(key: FacilityWideGroup) {
    const labels: Record<FacilityWideGroup, string> = {
      matron: "Matron",
      head: "Coverage Nurse",
      porter: "Porter",
      intern: "Nurse Intern",
    };
    if (
      !confirm(
        `Clear draft ${labels[key]} shifts for ${periodLabel}?\nShifts already submitted or approved will NOT be affected.`,
      )
    )
      return;
    setBusy(true);
    try {
      const facilityNurseList = nurses.filter((n) => n.facility === effectiveFacility);
      const getIds = (k: FacilityWideGroup) => {
        if (k === "matron")
          return facilityNurseList.filter((n) => isMatron(n.role, n.facility)).map((n) => n.id);
        if (k === "head")
          return facilityNurseList.filter((n) => isGlobalHead(n.role, n.facility)).map((n) => n.id);
        if (k === "porter")
          return facilityNurseList.filter((n) => isPorterType(n.role, n.facility)).map((n) => n.id);
        return facilityNurseList.filter((n) => isInternType(n.role, n.facility)).map((n) => n.id);
      };
      const ids = getIds(key);
      const BATCH = 200;
      for (let i = 0; i < ids.length; i += BATCH) {
        await api.del(
          `/shift-assignments?nurse_ids=${ids.slice(i, i + BATCH).join(",")}&from=${ymd(startDate)}&to=${ymd(endDate)}&status=draft`,
        );
      }
      toast.success(`${labels[key]} draft cleared`);
      await qc.refetchQueries({ queryKey: ["assignments"] });
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to clear");
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitFacilityWide(key: FacilityWideGroup) {
    const labels: Record<FacilityWideGroup, string> = {
      matron: "Matron",
      head: "Coverage Nurse",
      porter: "Porter",
      intern: "Nurse Intern",
    };
    setBusy(true);
    try {
      const facilityNurseList = nurses.filter((n) => n.facility === effectiveFacility);
      const getIds = (k: FacilityWideGroup) => {
        if (k === "matron")
          return facilityNurseList.filter((n) => isMatron(n.role, n.facility)).map((n) => n.id);
        if (k === "head")
          return facilityNurseList.filter((n) => isGlobalHead(n.role, n.facility)).map((n) => n.id);
        if (k === "porter")
          return facilityNurseList.filter((n) => isPorterType(n.role, n.facility)).map((n) => n.id);
        return facilityNurseList.filter((n) => isInternType(n.role, n.facility)).map((n) => n.id);
      };
      const ids = getIds(key);
      const BATCH = 200;
      for (let i = 0; i < ids.length; i += BATCH) {
        await api
          .patch(
            `/shift-assignments?nurse_ids=${ids.slice(i, i + BATCH).join(",")}&shift_date_from=${ymd(startDate)}&shift_date_to=${ymd(endDate)}&status=draft`,
            { status: "submitted" },
          )
          .catch((e: unknown) => {
            toast.error(e instanceof Error ? e.message : "Failed to submit");
            throw e;
          });
      }
      await logAudit(
        "Submitted facility-wide rota for approval",
        `${labels[key]} · ${effectiveFacility} · ${ymd(startDate)} → ${ymd(endDate)}`,
      );
      api
        .post("/rota-transitions", {
          facility: effectiveFacility,
          ward: null,
          role_group: key,
          period_start: ymd(startDate),
          period_end: ymd(endDate),
          status: "submitted",
          actor_id: user?.id,
          actor_name: user?.email ?? null,
        })
        .catch(() => {});
      toast.success(`${labels[key]} schedule submitted for ${rotaApprover} review`);
      qc.invalidateQueries({ queryKey: ["assignments"] });
      qc.invalidateQueries({ queryKey: ["approvals"] });
    } catch {
      // error already toasted above
    } finally {
      setBusy(false);
    }
  }

  function openShiftPicker(
    e: React.MouseEvent<HTMLButtonElement>,
    nurseId: string,
    dateStr: string,
    ward: string | null,
  ) {
    if (!canEdit) return;
    // Head nurses (not admin) need an active, CNO-granted edit-access request
    // for this specific ward/period before they can touch a draft cell — see
    // the requestEditAccess panel above and the matching server-side check in
    // nurse-api/routes/shift-assignments.js. Open the request panel directly
    // instead of just telling them to go find it — one less thing to hunt for.
    if (activeRole === "head_nurse" && !isAdmin && !hasActiveEditGrant) {
      toast.error(
        `You'll need edit access from the ${editAccessApprover} for this ward/period first.`,
      );
      setShowEditRequestModal(true);
      return;
    }
    const existing = cellMap.get(`${nurseId}|${dateStr}`);
    if (existing && existing.status !== "draft") return;
    // LEAVE (approved leave) and LO (accepted locum) cells are locked — regenerate to change them.
    // Admins can still override a locum-locked cell — needed to manually reconcile a cell that
    // shows as "accepted" in locum_requests but never actually flipped in shift_assignments
    // (e.g. the nurse's shift-assignments PATCH failed after they accepted the invite).
    if (existing?.shift === "LEAVE") return;
    if (locumCellSet.has(`${nurseId}|${dateStr}`) && !isAdmin) return;
    const rect = e.currentTarget.getBoundingClientRect();
    // Picker is ~220px wide, 40px tall. Clamp so it stays inside the viewport.
    const pickerW = 220;
    const x = Math.min(rect.left, window.innerWidth - pickerW - 8);
    const spaceBelow = window.innerHeight - rect.bottom;
    const above = spaceBelow < 60;
    setShiftPicker({
      nurseId,
      dateStr,
      ward,
      existingId: existing?.id ?? null,
      x,
      y: above ? rect.top - 44 : rect.bottom + 4,
      above,
    });
  }

  async function applyShift(shift: ShiftCode) {
    if (!shiftPicker) return;
    const { nurseId, dateStr, ward, existingId } = shiftPicker;
    setShiftPicker(null);

    if (existingId) {
      // Optimistic: update the cache immediately so the cell reflects the change at once.
      qc.setQueriesData<Assignment[]>({ queryKey: ["assignments"] }, (old) =>
        old?.map((a) => (a.id === existingId ? { ...a, shift } : a)),
      );
      try {
        await api.patch(`/shift-assignments/${existingId}`, { shift });
      } catch (e: unknown) {
        qc.invalidateQueries({ queryKey: ["assignments"] }); // rollback
        toast.error(e instanceof Error ? e.message : "Failed to update");
        return;
      }
    } else {
      // New assignment — no ID yet, so post first then refresh.
      try {
        await api.post("/shift-assignments", {
          nurse_id: nurseId,
          ward,
          shift_date: dateStr,
          shift,
          status: "draft",
        });
      } catch (e: unknown) {
        toast.error(e instanceof Error ? e.message : "Failed to add");
        return;
      }
    }
    qc.invalidateQueries({ queryKey: ["assignments"] });
  }

  async function swapCells(a: Assignment, b: Assignment) {
    if (!canEdit) return;
    const configured = !!(a.configured_edit || b.configured_edit);
    // Only swap cells that are both still in draft status, and neither is LEAVE.
    if (a.status !== "draft" || b.status !== "draft") return;
    if (a.shift === "LEAVE" || b.shift === "LEAVE") return;
    if (locumCellSet.has(`${a.nurse_id}|${a.shift_date.slice(0, 10)}`)) return;
    if (locumCellSet.has(`${b.nurse_id}|${b.shift_date.slice(0, 10)}`)) return;

    // Optimistic: swap both shifts in the cache immediately.
    qc.setQueriesData<Assignment[]>({ queryKey: ["assignments"] }, (old) =>
      old?.map((x) => {
        if (x.id === a.id) return { ...x, shift: b.shift };
        if (x.id === b.id) return { ...x, shift: a.shift };
        return x;
      }),
    );

    try {
      if (configured)
        await api.post("/shift-assignments/configured-swap", {
          assignments: [a, b].map((cell) => ({
            id: cell.id,
            shift: cell.shift,
            definitionRunId: cell.shift_definition_run_id ?? cell.scheduling_run_id,
          })),
        });
      else
        await Promise.all([
          api.patch(`/shift-assignments/${a.id}`, { shift: b.shift }),
          api.patch(`/shift-assignments/${b.id}`, { shift: a.shift }),
        ]);
      const dateNote =
        a.shift_date.slice(0, 10) === b.shift_date.slice(0, 10)
          ? a.shift_date.slice(0, 10)
          : `${a.shift_date.slice(0, 10)} ↔ ${b.shift_date.slice(0, 10)}`;
      if (!configured) await logAudit("Swapped shifts", dateNote);
    } catch (e: unknown) {
      qc.invalidateQueries({ queryKey: ["assignments"] }); // rollback
      toast.error(e instanceof Error ? e.message : "Swap failed");
      return;
    }
    qc.invalidateQueries({ queryKey: ["assignments"] });
  }

  // ── Render ────────────────────────────────────────────────────────────────
  // Cell handlers are read through a ref so the memoised grid rows below always
  // call the latest versions without being rebuilt on every render.
  const cellHandlers = useRef({ openShiftPicker, swapCells });
  cellHandlers.current = { openShiftPicker, swapCells };

  // The grid rows are rebuilt only when the schedule, filters or drag state
  // change, not on every render (opening the shift picker, typing elsewhere,
  // background refreshes). A full month for a large facility is thousands of
  // cells, which made scrolling and changing period slow on phones.
  const { rows: gridRows, noMaleShifts } = useMemo(() => {
    // When showing "all wards" for a specific facility, sort ward nurses first
    // and facility-wide nurses last. The alphabetical API order scatters
    // facility-wide roles throughout the list, causing multiple dividers.
    const isFacilityWide = (role: string) =>
      isGlobalHead(role) || isMatron(role) || isPorterType(role) || isInternType(role);
    const displayList =
      effectiveFacility && !selectedWard && !selectedFacilityWide && !lockedWard
        ? [
            ...filteredNurses.filter((n) => !isFacilityWide(n.role)),
            ...filteredNurses.filter((n) => isFacilityWide(n.role)),
          ]
        : filteredNurses;
    const renderStaffRow = (n: (typeof displayList)[number]) => {
      // Hard guard: never render facility-wide roles in a ward-specific view.
      if (selectedWard && isFacilityWide(n.role)) {
        return [];
      }
      const rows = [];
      rows.push(
        <tr key={n.id} className="border-t hover:bg-muted/30">
          <td
            className={cn(
              "px-2 sm:px-3 py-2 sticky left-0 bg-card z-10 max-w-36 sm:max-w-none",
              colourCoding && genderOf(n.gender) && GENDER_STYLE[genderOf(n.gender)!].bar,
            )}
            title={
              colourCoding && genderOf(n.gender) ? GENDER_LABELS[genderOf(n.gender)!] : undefined
            }
          >
            <div className="font-medium text-xs sm:text-sm leading-tight">{n.name}</div>
            <div className="text-[11px] text-muted-foreground">{n.role}</div>
            {/* Phones: ward and scheduled hours sit under the name. */}
            <div className="sm:hidden text-[10px] text-muted-foreground tabular-nums">
              {[
                isGlobalHead(n.role, n.facility) ||
                isMatron(n.role, n.facility) ||
                isPorterType(n.role, n.facility)
                  ? null
                  : parseWards(n.ward)[0],
                (() => {
                  const h = nurseScheduledHours.get(n.id);
                  return h?.unavailable ? null : `${(h?.worked ?? 0) + (h?.leave ?? 0)}h`;
                })(),
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
            {leftOn.get(n.id) && (
              <div className="mt-0.5 inline-flex rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                Left · last day{" "}
                {new Date(`${leftOn.get(n.id)}T00:00:00`).toLocaleDateString("en-GB", {
                  day: "numeric",
                  month: "short",
                })}
              </div>
            )}
          </td>
          <td className="hidden sm:table-cell px-2 py-2 text-muted-foreground text-xs">
            {(() => {
              if (
                isGlobalHead(n.role, n.facility) ||
                isMatron(n.role, n.facility) ||
                isPorterType(n.role, n.facility)
              )
                return "—";
              const ws = parseWards(n.ward);
              if (!ws.length) return "—";
              return (
                <>
                  {ws[0]}
                  {ws.length > 1 && (
                    <span className="ml-0.5 text-[10px] opacity-60">+{ws.length - 1}</span>
                  )}
                </>
              );
            })()}
          </td>
          <td className="hidden sm:table-cell px-2 py-2 text-center text-xs font-medium tabular-nums">
            {(() => {
              const {
                worked = 0,
                leave = 0,
                unavailable = false,
              } = nurseScheduledHours.get(n.id) ?? {};
              const total = worked + leave;
              if (unavailable)
                return <span className="text-xs text-amber-700">Scheduled hours unavailable</span>;
              return (
                <>
                  <span
                    className={cn(
                      extraShiftIds.has(n.id)
                        ? "text-orange-600 dark:text-orange-400"
                        : "text-muted-foreground",
                    )}
                    title={
                      leave > 0
                        ? `${worked}h to work + ${leave}h leave-credited = ${total}h total`
                        : `${total}h to work`
                    }
                  >
                    {total}h
                  </span>
                  {leave > 0 && (
                    <div className="text-[10px] font-normal text-rose-600 dark:text-rose-400">
                      {worked}h + {leave}h leave
                    </div>
                  )}
                </>
              );
            })()}
          </td>
          {days.map((dt) => {
            const dateStr = ymd(dt);
            const isWeekend = dt.getDay() === 0 || dt.getDay() === 6;
            const cell = cellMap.get(`${n.id}|${dateStr}`);
            const isLocum = locumCellSet.has(`${n.id}|${dateStr}`);
            const isSwitch = switchCellSet.has(`${n.id}|${dateStr}`);
            // Visual-only: uses state (safe to lag one render behind)
            const isDragOver =
              dragging && cell && dragging.id !== cell.id && cell.status === "draft";
            return (
              <td
                key={dateStr}
                className={cn(
                  "px-0.5 py-1 text-center",
                  isWeekend && "bg-red-50/60 dark:bg-red-950/10",
                )}
              >
                <button
                  type="button"
                  draggable={
                    !!cell &&
                    canEdit &&
                    cell.status === "draft" &&
                    cell.shift !== "LEAVE" &&
                    !isLocum
                  }
                  onClick={(e) => cellHandlers.current.openShiftPicker(e, n.id, dateStr, n.ward)}
                  onDragStart={(e) => {
                    if (
                      !cell ||
                      !canEdit ||
                      cell.status !== "draft" ||
                      cell.shift === "LEAVE" ||
                      isLocum
                    )
                      return;
                    // Write to ref immediately — visible to all handlers this frame
                    draggingRef.current = cell;
                    setDragging(cell);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", cell.id);
                  }}
                  onDragEnd={() => {
                    draggingRef.current = null;
                    setDragging(null);
                  }}
                  onDragOver={(e) => {
                    // Use ref — guaranteed current even before React re-renders.
                    // Allow dropping on any OTHER draft cell (any date, any nurse row).
                    // Never allow dropping onto a LEAVE or LO cell.
                    const src = draggingRef.current;
                    if (
                      src &&
                      cell &&
                      src.id !== cell.id &&
                      cell.status === "draft" &&
                      cell.shift !== "LEAVE" &&
                      !isLocum
                    ) {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const src = draggingRef.current;
                    if (src && cell && src.id !== cell.id && cell.shift !== "LEAVE" && !isLocum) {
                      cellHandlers.current.swapCells(src, cell);
                    }
                    draggingRef.current = null;
                    setDragging(null);
                  }}
                  className={cn(
                    "block w-full min-h-8 text-[10px] font-bold py-2 rounded border transition",
                    cell
                      ? isLocum
                        ? "bg-black text-white border-black"
                        : shiftClass(cell.shift)
                      : "bg-muted/30 text-muted-foreground/40 border-transparent hover:bg-muted",
                    // Switch-covered cells keep their normal shift color (still a
                    // real, legible M/N/etc.) but get a distinct ring so a switch
                    // is visible at a glance without hiding what shift it actually is.
                    cell &&
                      isSwitch &&
                      !isLocum &&
                      "ring-2 ring-inset ring-sky-500 dark:ring-sky-400",
                    isDragOver && cell?.status === "draft" && "ring-2 ring-primary scale-105",
                    dragging && dragging.id === cell?.id && "opacity-40",
                    isWindowLocked || cell?.shift === "LEAVE" || isLocum
                      ? "cursor-not-allowed opacity-80"
                      : !canEdit
                        ? "cursor-default"
                        : "",
                  )}
                  title={[
                    assignmentDescription(cell),
                    isWindowLocked
                      ? windowLockStatus === "published"
                        ? "Published — this schedule is locked"
                        : "Submitted for approval — return to draft to edit"
                      : cell?.shift === "LEAVE"
                        ? `Approved ${cell.leave_type ?? ""} leave — regenerate the rota to update`
                        : isLocum
                          ? "Accepted locum shift — cannot be manually edited"
                          : isSwitch
                            ? "Shift switch — covers or replaces this nurse's original assignment"
                            : canEdit
                              ? "Click to cycle · drag to swap with same-day shift"
                              : "View only",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                >
                  {cell
                    ? isLocum
                      ? "LO"
                      : cell.shift === "LEAVE"
                        ? (cell.leave_type && LEAVE_TYPE_ABBR[cell.leave_type]) || "LEAVE"
                        : cell.shift
                    : "—"}
                  {cell && isSwitch && !isLocum && (
                    <span className="ml-0.5 text-sky-600 dark:text-sky-300">⇄</span>
                  )}
                  {cell?.work_facility && cell.work_facility !== n.facility && (
                    <span
                      className="ml-0.5 text-violet-600 dark:text-violet-300"
                      title={`${(() => {
                        const kind = locationSwitchByCell.get(`${n.id}|${dateStr}`);
                        return kind ? `${LOCATION_SWITCH_LABELS[kind]} — ` : "";
                      })()}Worked at ${cell.work_facility}`}
                    >
                      ↗
                    </span>
                  )}
                </button>
              </td>
            );
          })}
        </tr>,
      );
      return rows;
    };

    // Visiting staff: read-only rows showing only the duties they work
    // here, marked with where they are from and the kind of switch.
    const visitorsById = new Map(visitingStaff.map((v) => [v.nurse.id, v]));
    const renderVisitorRow = (n: (typeof displayList)[number]) => {
      const visit = visitorsById.get(n.id)!;
      return [
        <tr key={`visiting-${n.id}`} className="border-t bg-violet-50/50 dark:bg-violet-950/20">
          <td
            className={cn(
              "px-2 sm:px-3 py-2 sticky left-0 bg-violet-50 dark:bg-violet-950 z-10 max-w-36 sm:max-w-none",
              colourCoding && genderOf(n.gender) && GENDER_STYLE[genderOf(n.gender)!].bar,
            )}
          >
            <div className="font-medium">{n.name}</div>
            <div className="text-[11px] text-muted-foreground">{n.role}</div>
            <div className="mt-0.5 inline-flex items-center rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 dark:bg-violet-900 dark:text-violet-200">
              ↙ Visiting from {n.facility ?? "another location"}
            </div>
            {[
              ...new Set(
                [...visit.cells.keys()].flatMap((date) => {
                  const kind = locationSwitchByCell.get(`${n.id}|${date}`);
                  return kind ? [LOCATION_SWITCH_SHORT[kind]] : [];
                }),
              ),
            ].map((label) => (
              <div
                key={label}
                className="mt-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300"
              >
                Inter-facility swap · {label}
              </div>
            ))}
          </td>
          <td className="hidden sm:table-cell px-2 py-2 text-muted-foreground text-xs">
            {visit.ward ?? "—"}
          </td>
          <td className="hidden sm:table-cell px-2 py-2 text-center text-xs text-muted-foreground">
            —
          </td>
          {days.map((dt) => {
            const dateStr = ymd(dt);
            const cell = visit.cells.get(dateStr);
            const kind = locationSwitchByCell.get(`${n.id}|${dateStr}`);
            const isWeekend = dt.getDay() === 0 || dt.getDay() === 6;
            return (
              <td
                key={dateStr}
                className={cn(
                  "px-0.5 py-1 text-center",
                  isWeekend && "bg-red-50/60 dark:bg-red-950/10",
                )}
              >
                {cell ? (
                  <div
                    className={cn(
                      "block w-full min-h-8 text-[10px] font-bold py-2 rounded border ring-2 ring-inset ring-violet-500 dark:ring-violet-400",
                      shiftClass(cell.shift),
                    )}
                    title={[
                      assignmentDescription(cell),
                      kind ? LOCATION_SWITCH_LABELS[kind] : "Swap between locations",
                      `From ${n.facility ?? "another location"}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  >
                    {cell.shift}
                    <span className="ml-0.5 text-violet-600 dark:text-violet-300">
                      {kind === "shift-for-shift" ? "⇄" : "↙"}
                    </span>
                  </div>
                ) : (
                  <span className="text-[10px] text-muted-foreground/40">·</span>
                )}
              </td>
            );
          })}
        </tr>,
      ];
    };

    // Teams: each ward (and the facility-wide staff) lists nurses, then
    // nursing assistants, followed by how many of each are on duty
    // every day and night. Visiting staff join the team they cover,
    // listed after the team's own staff.
    const teams = new Map<string, typeof displayList>();
    for (const n of displayList) {
      if (selectedWard && isFacilityWide(n.role)) continue;
      const team =
        selectedWard || selectedFacilityWide || lockedWard
          ? ""
          : isFacilityWide(n.role)
            ? "Facility-wide staff"
            : (parseWards(n.ward)[0] ?? "No ward");
      (teams.get(team) ?? teams.set(team, []).get(team)!).push(n);
    }
    for (const v of visitingStaff) {
      const team =
        selectedWard || selectedFacilityWide || lockedWard ? "" : (v.ward ?? "Facility-wide staff");
      (teams.get(team) ?? teams.set(team, []).get(team)!).push(v.nurse);
    }
    const dates = days.map(ymd);
    const sectionRow = (key: string, label: string, count: number) => (
      <tr key={key} className="border-t bg-muted/40">
        {[
          { span: 1 + days.length, cls: "sm:hidden" },
          { span: 3 + days.length, cls: "hidden sm:table-cell" },
        ].map(({ span, cls }) => (
          <td
            key={span}
            colSpan={span}
            className={cn(
              "px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground",
              cls,
            )}
          >
            <span className="sticky left-3">
              {label} · {count}
            </span>
          </td>
        ))}
      </tr>
    );
    const lastTeams = ["No ward", "Facility-wide staff"];
    const orderedTeams = [...teams].sort(
      ([a], [b]) => lastTeams.indexOf(a) - lastTeams.indexOf(b) || a.localeCompare(b),
    );
    // Shifts with nurses on duty but no male nurse (gender mix warning).
    const noMaleShifts: { team: string; code: string; date: string }[] = [];
    const rows = orderedTeams.flatMap(([team, members]) => {
      const groups = splitByCategory(members);
      // Duties switched to another location count there, not here.
      const cellOf = (id: string, date: string) => {
        const visit = visitorsById.get(id);
        if (visit) return visit.cells.get(date);
        const cell = cellMap.get(`${id}|${date}`);
        return cell?.work_facility && effectiveFacility && cell.work_facility !== effectiveFacility
          ? undefined
          : cell;
      };
      const totals = dutyTotals(members, dates, cellOf);
      // Wards only: facility-wide staff (matrons, coverage nurses…) aren't a shift team.
      const teamName = team || selectedWard || lockedWard || "";
      const warnTeam =
        noMaleWarning && !!teamName && !selectedFacilityWide && !lastTeams.includes(teamName);
      const genderRows = groups.flatMap((group) => {
        const warnHere = warnTeam && group.category === "nurse";
        if (!showGenderSplit && !warnHere) return [];
        return shiftMix(members, group.category, dates, cellOf).map((mix) => {
          const gaps = new Set(warnHere ? noMaleDays(mix) : []);
          for (const i of gaps)
            noMaleShifts.push({ team: teamName, code: mix.code, date: dates[i] });
          if (!showGenderSplit && gaps.size === 0) return null;
          return (
            <tr
              key={`${team}|${group.category}|mix|${mix.code}`}
              className="border-t bg-muted/10 text-[11px]"
            >
              {[
                { span: 1, cls: "sm:hidden" },
                { span: 3, cls: "hidden sm:table-cell" },
              ].map(({ span, cls }) => (
                <td
                  key={span}
                  colSpan={span}
                  className={cn(
                    "px-2 sm:px-3 py-1 sticky left-0 bg-muted/10 z-10 text-muted-foreground",
                    cls,
                  )}
                >
                  {CATEGORY_LABELS[group.category]} · {mix.code} ·{" "}
                  {showGenderSplit ? "male : female" : "no male nurse"}
                </td>
              ))}
              {dates.map((date, i) => {
                const male = mix.male[i];
                const female = mix.female[i];
                const unknown = mix.unknown[i];
                const onDuty = male + female + unknown;
                const gap = gaps.has(i);
                return (
                  <td
                    key={date}
                    className={cn(
                      "text-center tabular-nums whitespace-nowrap",
                      gap
                        ? "bg-amber-100 font-semibold text-amber-900 dark:bg-amber-950/50 dark:text-amber-200"
                        : onDuty === 0
                          ? "text-muted-foreground/40"
                          : "text-muted-foreground",
                    )}
                    title={
                      onDuty
                        ? [
                            `${mix.code}: ${male} male, ${female} female`,
                            unknown ? `${unknown} not recorded` : "",
                            gap ? "No male nurse on this shift" : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : undefined
                    }
                  >
                    {showGenderSplit
                      ? onDuty
                        ? `${male}:${female}${unknown ? "+" : ""}`
                        : "·"
                      : gap
                        ? "!"
                        : ""}
                  </td>
                );
              })}
            </tr>
          );
        });
      });
      return [
        ...groups.flatMap((group) => [
          sectionRow(
            `${team}|${group.category}`,
            `${team ? `${team} · ` : ""}${CATEGORY_LABELS[group.category]}`,
            group.staff.length,
          ),
          ...group.staff.flatMap((n) =>
            visitorsById.has(n.id) ? renderVisitorRow(n) : renderStaffRow(n),
          ),
        ]),
        ...groups.flatMap((group) =>
          (["day", "night"] as const).map((period) => (
            <tr
              key={`${team}|${group.category}|${period}`}
              className="border-t bg-muted/20 text-xs"
            >
              {[
                { span: 1, cls: "sm:hidden" },
                { span: 3, cls: "hidden sm:table-cell" },
              ].map(({ span, cls }) => (
                <td
                  key={span}
                  colSpan={span}
                  className={cn(
                    "px-2 sm:px-3 py-1.5 sticky left-0 bg-muted/20 z-10 font-medium text-muted-foreground",
                    cls,
                  )}
                >
                  {CATEGORY_LABELS[group.category]} on duty · {period === "day" ? "Day" : "Night"}
                </td>
              ))}
              {totals[group.category][period].map((count, i) => (
                <td
                  key={dates[i]}
                  className={cn(
                    "text-center tabular-nums",
                    count === 0 ? "text-muted-foreground/60" : "font-semibold",
                  )}
                >
                  {count}
                </td>
              ))}
            </tr>
          )),
        ),
        ...genderRows.filter((row): row is ReactElement => row !== null),
      ];
    });
    return { rows, noMaleShifts };
  }, [
    colourCoding,
    showGenderSplit,
    noMaleWarning,
    effectiveFacility,
    selectedWard,
    selectedFacilityWide,
    lockedWard,
    filteredNurses,
    leftOn,
    nurseScheduledHours,
    extraShiftIds,
    days,
    cellMap,
    locumCellSet,
    switchCellSet,
    dragging,
    canEdit,
    isWindowLocked,
    windowLockStatus,
    locationSwitchByCell,
    visitingStaff,
  ]);

  const filteredAssignmentCount = useMemo(() => {
    const ids = new Set(filteredNurses.map((n) => n.id));
    return assignments.filter((a) => ids.has(a.nurse_id)).length;
  }, [assignments, filteredNurses]);
  return (
    <div>
      {/* Slim indeterminate bar — shown while generation / clear / submit is in flight */}
      {busy && (
        <div
          className="fixed inset-x-0 top-0 z-60 h-0.75 overflow-hidden bg-primary/15"
          aria-hidden
        >
          <div
            className="absolute inset-y-0 w-2/5 rounded-full bg-primary"
            style={{
              boxShadow: "0 0 10px 2px hsl(var(--primary) / 0.45)",
              animation: "busy-bar 1.4s ease-in-out infinite",
            }}
          />
        </div>
      )}
      <PageHeader
        title="Rota"
        subtitle={
          isLoading
            ? "Loading schedule…"
            : hasSchedule
              ? `${periodSummary}${pastPeriod ? " (read-only)" : ""}`
              : pastPeriod
                ? `${periodSummary} · no schedule`
                : `${periodSummary} · generate a schedule to view the rota`
        }
      />

      {/* Workflow banner — generate or submit draft */}
      {canGenerate &&
        workflowStatus?.firstRotaPublished &&
        workflowStatus.leaveIsClosed &&
        (workflowStatus.nextRotaStage === "none" || workflowStatus.nextRotaStage === "draft") && (
          <div
            className={`flex items-start gap-3 rounded-lg border px-4 py-3 mb-2 text-sm ${
              workflowStatus.nextRotaStage === "draft"
                ? "border-amber-300 bg-amber-50 text-amber-800 dark:bg-amber-950/20 dark:text-amber-300 dark:border-amber-700"
                : "border-blue-300 bg-blue-50 text-blue-800 dark:bg-blue-950/20 dark:text-blue-300 dark:border-blue-700"
            }`}
          >
            {workflowStatus.nextRotaStage === "draft" ? (
              <Send className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <Wand2 className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            <div>
              <p className="font-medium">
                {workflowStatus.nextRotaStage === "draft"
                  ? "Draft rota ready — submit for approval"
                  : "Rota not yet generated (admin override)"}
              </p>
              <p className="mt-0.5 opacity-80">
                {workflowStatus.nextRotaStage === "draft"
                  ? `The draft schedule for the period starting ${fmtWD(workflowStatus.nextPeriodStart)} is ready. Review it below and submit for approval.`
                  : `The rota for the period starting ${fmtWD(workflowStatus.nextPeriodStart)} auto-generates on schedule (T-19). Use this only to trigger it early.`}
              </p>
            </div>
          </div>
        )}

      {/* Edit-access panel — head nurses need a CNO-granted request to edit a
          draft ward/facility-wide unit; admin and other roles are unaffected.
          Also shown once the unit's moved past draft, but ONLY when a new/
          unscheduled nurse already has a generated (draft) schedule in it —
          matches the backend's narrow post-draft exception exactly, so this
          never invites a request that would just get rejected. */}
      {activeRole === "head_nurse" &&
        canRequestRotaEditAccess &&
        !pastPeriod &&
        editUnit &&
        (windowLockStatus === "draft" || unitHasNewStaffDraft) && (
          <div
            className={cn(
              "flex items-start gap-3 rounded-lg border px-4 py-3 mb-2 text-sm",
              hasActiveEditGrant
                ? "border-emerald-300 bg-emerald-50 text-emerald-800 dark:bg-emerald-950/20 dark:text-emerald-300 dark:border-emerald-700"
                : myEditRequest?.status === "Pending"
                  ? "border-amber-300 bg-amber-50 text-amber-800 dark:bg-amber-950/20 dark:text-amber-300 dark:border-amber-700"
                  : "border-border bg-muted/40 text-muted-foreground",
            )}
          >
            <Lock className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="flex-1">
              {hasActiveEditGrant ? (
                <p className="font-medium">
                  Edit access granted — you can make changes until this is submitted.
                </p>
              ) : myEditRequest?.status === "Pending" ? (
                <p className="font-medium">
                  Edit access requested — waiting on {editAccessApprover}.
                </p>
              ) : (
                <>
                  <p className="font-medium">
                    {windowLockStatus === "draft"
                      ? "This draft is locked for editing."
                      : "A new staff member's generated schedule here is locked for editing."}
                  </p>
                  <p className="mt-0.5 opacity-80">
                    Request edit access from {editAccessApprover} before making changes
                    {myEditRequest?.status === "Declined"
                      ? " — your last request was declined."
                      : "."}
                  </p>
                </>
              )}
            </div>
            {!hasActiveEditGrant && myEditRequest?.status !== "Pending" && (
              <button
                type="button"
                onClick={() => setShowEditRequestModal(true)}
                className="h-8 px-3 rounded-md bg-primary text-primary-foreground text-xs font-medium shrink-0"
              >
                Request Edit Access
              </button>
            )}
          </div>
        )}

      {showEditRequestModal && (
        <div
          className="fixed inset-0 z-50 grid place-items-center p-4 bg-black/50"
          onClick={() => setShowEditRequestModal(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-card border rounded-xl shadow-card w-full max-w-sm p-5 space-y-3"
          >
            <h2 className="font-semibold">Request edit access</h2>
            <p className="text-xs text-muted-foreground">
              {editUnit} · {ymd(startDate)} → {ymd(endDate)}
            </p>
            <textarea
              autoFocus
              rows={3}
              placeholder="Reason for the change"
              value={editRequestReason}
              onChange={(e) => setEditRequestReason(e.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring resize-none"
            />
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowEditRequestModal(false)}
                disabled={submittingEditRequest}
                className="h-9 px-4 rounded-md border bg-card text-sm hover:bg-muted disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void requestEditAccess()}
                disabled={submittingEditRequest || !editRequestReason.trim()}
                className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
              >
                {submittingEditRequest ? "Sending…" : "Send Request"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toolbar row 1 */}
      <div className="flex flex-wrap items-center gap-2 mb-2">
        {/* Rota period (month) navigation — past periods are read-only; the
            next period is the furthest ahead a rota can be prepared. */}
        <div className="inline-flex rounded-md border bg-card">
          <button
            type="button"
            onClick={() => period && setPeriodDate(addDaysYmd(period.start, -1))}
            disabled={!period}
            className="h-9 w-9 grid place-items-center hover:bg-muted disabled:opacity-30 disabled:cursor-not-allowed"
            title="Previous month"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setPeriodDate(null)}
            disabled={startOffset === 0}
            className="px-3 text-xs font-medium flex items-center select-none min-w-32 justify-center disabled:cursor-default"
            title={startOffset === 0 ? "Current rota period" : "Back to the current rota period"}
          >
            {windowLoading ? "…" : periodLabel}
            {startOffset === 0 && !windowLoading && (
              <span className="ml-1.5 text-muted-foreground font-normal">· Current</span>
            )}
          </button>
          <button
            type="button"
            onClick={() => period && setPeriodDate(addDaysYmd(period.end, 1))}
            disabled={!period || startOffset > 0}
            className="h-9 w-9 grid place-items-center hover:bg-muted disabled:opacity-30 disabled:cursor-not-allowed"
            title="Next month"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>

        {/* Facility and ward filters moved to card strips below the toolbar */}

        {/* Ward filter — locked for nurse role; otherwise handled by ward chips below */}
        {lockedWard && (
          <span className="h-9 px-3 rounded-md border bg-muted text-sm flex items-center font-medium text-muted-foreground">
            {lockedWard}
          </span>
        )}

        {/* Role filter — hidden for nurse role */}
        {!isNurseTier && (
          <select
            title="Role"
            value={selectedRole}
            onChange={(e) => setSelectedRole(e.target.value)}
            className="h-9 px-2 rounded-md border bg-card text-sm outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="">All Roles</option>
            {availableRoles.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        )}

        {/* Search — hidden when viewing own schedule only */}
        {!myOnly && !isNurseTier && (
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
            <input
              type="search"
              placeholder="Search nurse…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="h-9 pl-8 pr-7 w-64 rounded-md border bg-card text-sm outline-none focus:ring-2 focus:ring-ring"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label="Clear search"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Facility card strip — admin/CNO/HR see clickable cards; locked-facility users see a static selected card */}
      {!isNurseTier && !lockedWard && (
        <div className="flex flex-wrap gap-2 pb-1">
          {canFilterFacility ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setSelectedFacility("");
                  setSelectedWard("");
                  setSelectedRole("");
                }}
                className={cn(
                  "shrink-0 inline-flex items-center gap-1.5 h-9 px-4 rounded-xl border text-sm font-medium transition-all",
                  effectiveFacility === ""
                    ? "bg-primary text-primary-foreground border-primary shadow-sm"
                    : "bg-card text-muted-foreground border hover:bg-muted",
                )}
              >
                All facilities
              </button>
              {FACILITIES.map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => {
                    setSelectedFacility(f);
                    setSelectedWard("");
                    setSelectedRole("");
                  }}
                  className={cn(
                    "shrink-0 inline-flex items-center gap-2 h-9 px-4 rounded-xl border text-sm font-medium transition-all",
                    effectiveFacility === f
                      ? "bg-primary text-primary-foreground border-primary shadow-sm"
                      : "bg-card text-muted-foreground border hover:bg-muted",
                  )}
                >
                  <Building2 className="h-3.5 w-3.5 shrink-0" />
                  {f}
                </button>
              ))}
            </>
          ) : lockedFacility ? (
            <span className="shrink-0 inline-flex items-center gap-2 h-9 px-4 rounded-xl border text-sm font-medium bg-primary/10 text-primary border-primary/30">
              <Building2 className="h-3.5 w-3.5 shrink-0" />
              {lockedFacility}
            </span>
          ) : null}
        </div>
      )}

      {/* Ward chip strip — visible once a specific facility is selected */}
      {!lockedWard && !isNurseTier && effectiveFacility && facilityFilteredWards.length > 0 && (
        <div className="border-t pt-3 pb-1">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">
            Wards
          </p>
          <div className="flex gap-2.5 overflow-x-auto pb-2 scrollbar-thin">
            <button
              type="button"
              onClick={() => {
                setSelectedWard("");
                setSelectedFacilityWide("");
              }}
              className={cn(
                "shrink-0 inline-flex items-center gap-1.5 h-9 px-4 rounded-full border text-xs font-medium transition-all",
                selectedWard === "" && selectedFacilityWide === ""
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card text-muted-foreground border hover:bg-muted",
              )}
            >
              All wards
            </button>
            {facilityFilteredWards.map((w) => {
              const status = wardStatusMap.get(w.name) ?? "none";
              const isSelected = selectedWard === w.name;
              const chipCls: Record<string, string> = {
                none: "border-border bg-muted/50 text-muted-foreground",
                draft:
                  "border-amber-200 bg-amber-50 text-amber-800 dark:bg-amber-950/30 dark:border-amber-700 dark:text-amber-300",
                submitted:
                  "border-sky-200 bg-sky-50 text-sky-800 dark:bg-sky-950/30 dark:border-sky-700 dark:text-sky-300",
                cno_approved:
                  "border-violet-200 bg-violet-50 text-violet-800 dark:bg-violet-950/30 dark:border-violet-700 dark:text-violet-300",
                published:
                  "border-emerald-200 bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:border-emerald-700 dark:text-emerald-300",
              };
              const dotCls: Record<string, string> = {
                none: "bg-muted-foreground/30",
                draft: "bg-amber-400",
                submitted: "bg-sky-400",
                cno_approved: "bg-violet-400",
                published: "bg-emerald-500",
              };
              const statusLabel: Record<string, string> = {
                none: "No draft",
                draft: "Draft",
                submitted: "Submitted",
                cno_approved: approvedBadge,
                published: "Published",
              };
              return (
                <button
                  key={w.name}
                  type="button"
                  onClick={() => {
                    setSelectedWard(isSelected ? "" : w.name);
                    setSelectedFacilityWide("");
                  }}
                  className={cn(
                    "shrink-0 inline-flex items-center gap-1.5 h-9 px-4 rounded-full border text-xs font-medium transition-all",
                    chipCls[status] ?? chipCls.none,
                    isSelected && "ring-2 ring-offset-1 ring-primary shadow-sm",
                  )}
                >
                  <span
                    className={cn("h-2 w-2 rounded-full shrink-0", dotCls[status] ?? dotCls.none)}
                  />
                  {w.name}
                  <span className="opacity-60 text-[11px]">{statusLabel[status] ?? ""}</span>
                </button>
              );
            })}
          </div>
          {selectedWard && (
            <div className="flex items-center gap-2 mt-3 flex-wrap">
              {isWindowLocked ? (
                <>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 h-9 px-3 rounded-md border text-xs font-medium",
                      windowLockStatus === "published"
                        ? "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300"
                        : windowLockStatus === "cno_approved"
                          ? "border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-700 dark:bg-violet-950/30 dark:text-violet-300"
                          : "border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-700 dark:bg-sky-950/30 dark:text-sky-300",
                    )}
                  >
                    {windowLockStatus === "published" ? (
                      <Lock className="h-3.5 w-3.5" />
                    ) : (
                      <Clock className="h-3.5 w-3.5" />
                    )}
                    {windowLockStatus === "published" && "Published — read only"}
                    {windowLockStatus === "cno_approved" &&
                      `Approved by ${rotaApprover} — awaiting publication`}
                    {windowLockStatus === "submitted" &&
                      `Submitted — awaiting ${rotaApprover} approval`}
                  </span>
                  {/* New/reactivated staff in a locked ward — generate their draft first */}
                  {canScheduleNewStaff && unscheduledWardNurses.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleGenerateForUnscheduled()}
                      disabled={busy}
                      className="h-9 px-4 rounded-md bg-emerald-600 text-white text-sm font-semibold inline-flex items-center gap-2 hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <CalendarDays className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} />
                      {busy
                        ? "Generating..."
                        : unscheduledWardNurses.length === 1
                          ? `Generate for ${unscheduledWardNurses[0].name.split(" ")[0]}`
                          : `Generate for ${unscheduledWardNurses.length} new staff`}
                    </button>
                  )}
                  {/* Draft exists for new staff in a published ward — publish directly to existing rota */}
                  {windowLockStatus === "published" &&
                    canScheduleNewStaff &&
                    newStaffWithDraft.length > 0 && (
                      <button
                        type="button"
                        onClick={() => void handlePublishNewStaff()}
                        disabled={busy}
                        className="h-9 px-4 rounded-md bg-blue-600 text-white text-sm font-semibold inline-flex items-center gap-2 hover:bg-blue-700 disabled:opacity-50"
                      >
                        <CheckCircle className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} />
                        {busy
                          ? "Publishing…"
                          : newStaffWithDraft.length === 1
                            ? `Submit for ${newStaffWithDraft[0].name.split(" ")[0]}`
                            : `Submit for ${newStaffWithDraft.length} staff`}
                      </button>
                    )}
                  {/* Draft exists for new staff while the ward is already in review */}
                  {windowLockStatus !== "published" &&
                    canSubmit &&
                    newStaffWithDraft.length > 0 && (
                      <button
                        type="button"
                        onClick={() => void handleSubmitRota()}
                        disabled={busy}
                        className="h-9 px-4 rounded-md bg-blue-600 text-white text-sm font-semibold inline-flex items-center gap-2 hover:bg-blue-700 disabled:opacity-50"
                      >
                        <Send className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} />
                        {busy
                          ? "Submitting..."
                          : newStaffWithDraft.length === 1
                            ? `Submit for ${newStaffWithDraft[0].name.split(" ")[0]}`
                            : `Submit for ${newStaffWithDraft.length} staff`}
                      </button>
                    )}
                </>
              ) : (
                <>
                  {/* Generate for new / reactivated staff in this ward */}
                  {canScheduleNewStaff && unscheduledWardNurses.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleGenerateForUnscheduled()}
                      disabled={busy}
                      className="h-9 px-4 rounded-md bg-emerald-600 text-white text-sm font-semibold inline-flex items-center gap-2 hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <CalendarDays className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} />
                      {busy
                        ? "Generating…"
                        : unscheduledWardNurses.length === 1
                          ? `Generate for ${unscheduledWardNurses[0].name.split(" ")[0]}`
                          : `Generate for ${unscheduledWardNurses.length} new staff`}
                    </button>
                  )}
                  {(() => {
                    const wSlug = selectedWard.toLowerCase().replace(/\s+/g, "_");
                    const regenNeeded =
                      wardStatusMap.get(selectedWard) === "draft" && isRegenNeededFor(wSlug);
                    return regenNeeded ? (
                      <button
                        type="button"
                        onClick={() => void regenerateFromRota(wSlug, selectedWard)}
                        disabled={busy}
                        className="h-9 px-4 rounded-md bg-amber-600 text-white text-sm font-semibold inline-flex items-center gap-2 hover:bg-amber-700 disabled:opacity-50"
                      >
                        <RefreshCw className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} />
                        {busy ? "Regenerating…" : "Regenerate"}
                      </button>
                    ) : (
                      <>
                        {canEdit && wardStatusMap.get(selectedWard) === "draft" && (
                          <button
                            type="button"
                            onClick={handleClear}
                            disabled={busy}
                            className="h-9 px-3 rounded-md border text-sm inline-flex items-center gap-1.5 hover:bg-muted disabled:opacity-50"
                          >
                            <Trash2 className="h-4 w-4" /> Clear draft
                          </button>
                        )}
                        {canSubmit && wardStatusMap.get(selectedWard) === "draft" && (
                          <button
                            type="button"
                            onClick={handleSubmitRota}
                            disabled={busy}
                            className="h-9 px-3 rounded-md border text-sm inline-flex items-center gap-1.5 hover:bg-muted disabled:opacity-50"
                          >
                            <Send className="h-4 w-4" /> Submit for approval
                          </button>
                        )}
                      </>
                    );
                  })()}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Facility-wide staff cards — each role group has its own generate / clear / submit */}
      {!lockedWard && !isNurseTier && effectiveFacility && facilityWideCardGroups.length > 0 && (
        <div className="border-t pt-3 pb-2">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">
            Facility-wide staff
          </p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {facilityWideCardGroups.map(({ key, label, count }) => {
              const status = facilityWideStatusMap[key];
              const isSelected = selectedFacilityWide === key;
              const isLocked = ["submitted", "cno_approved", "published"].includes(status);
              const unscheduledFwNurses = unscheduledFwMap.get(key) ?? [];
              const draftOnlyFwNurses = draftOnlyFwMap.get(key) ?? [];
              const showNewStaffGenerate =
                canScheduleNewStaff &&
                unscheduledFwNurses.length > 0 &&
                !(canGenerate && status === "none");
              const showNewStaffDirectPublish =
                canScheduleNewStaff && status === "published" && draftOnlyFwNurses.length > 0;
              const showNewStaffReviewSubmit =
                canSubmit &&
                (status === "submitted" || status === "cno_approved") &&
                draftOnlyFwNurses.length > 0;
              const chipCls: Record<string, string> = {
                none: "border-border",
                draft: "border-amber-200 dark:border-amber-700",
                submitted: "border-sky-200 dark:border-sky-700",
                cno_approved: "border-violet-200 dark:border-violet-700",
                published: "border-emerald-200 dark:border-emerald-700",
              };
              const dotCls: Record<string, string> = {
                none: "bg-muted-foreground/30",
                draft: "bg-amber-400",
                submitted: "bg-sky-400",
                cno_approved: "bg-violet-400",
                published: "bg-emerald-500",
              };
              const statusLabel: Record<string, string> = {
                none: "No draft",
                draft: "Draft",
                submitted: "Submitted",
                cno_approved: approvedBadge,
                published: "Published",
              };
              return (
                <div
                  key={key}
                  onClick={() => {
                    setSelectedFacilityWide(isSelected ? "" : key);
                    setSelectedWard("");
                  }}
                  className={cn(
                    "rounded-xl border p-3 cursor-pointer transition-all select-none",
                    chipCls[status] ?? chipCls.none,
                    isSelected ? "ring-2 ring-primary bg-primary/5" : "bg-card hover:bg-muted/40",
                  )}
                >
                  <div className="flex items-start justify-between gap-1 mb-2">
                    <div>
                      <p className="text-xs font-semibold">{label}</p>
                      <p className="text-[11px] text-muted-foreground">{count} staff</p>
                    </div>
                    <span className="inline-flex items-center gap-1 text-[10px] font-medium shrink-0">
                      <span
                        className={cn(
                          "h-1.5 w-1.5 rounded-full shrink-0",
                          dotCls[status] ?? dotCls.none,
                        )}
                      />
                      {statusLabel[status] ?? ""}
                    </span>
                  </div>

                  {/* Action buttons — each stops propagation individually so clicking a button doesn't also toggle the card */}
                  <div className="flex gap-1 flex-wrap">
                    {canGenerate && status === "none" && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openFwDialog(key);
                        }}
                        disabled={busy}
                        className="h-7 px-2 rounded border text-[11px] font-medium inline-flex items-center gap-1 bg-primary/10 hover:bg-primary/20 text-primary border-primary/20 disabled:opacity-50"
                      >
                        <Wand2 className="h-3 w-3" /> Generate
                      </button>
                    )}
                    {showNewStaffGenerate && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleGenerateForUnscheduledFw(key, unscheduledFwNurses);
                        }}
                        disabled={busy}
                        className="h-7 px-2 rounded border text-[11px] font-medium inline-flex items-center gap-1 bg-emerald-600 hover:bg-emerald-700 text-white border-emerald-600 disabled:opacity-50"
                      >
                        <CalendarDays className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
                        {busy
                          ? "..."
                          : unscheduledFwNurses.length === 1
                            ? `Generate for ${unscheduledFwNurses[0].name.split(" ")[0]}`
                            : `Generate for ${unscheduledFwNurses.length} staff`}
                      </button>
                    )}
                    {status === "draft" && isRegenNeededFor(key) ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void regenerateFromRota(key);
                        }}
                        disabled={busy}
                        className="h-7 px-2 rounded border text-[11px] font-semibold inline-flex items-center gap-1 bg-amber-600 hover:bg-amber-700 text-white border-amber-600 disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
                        {busy ? "…" : "Regenerate"}
                      </button>
                    ) : (
                      <>
                        {status === "draft" && canEdit && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleClearFacilityWide(key);
                            }}
                            disabled={busy}
                            className="h-7 px-2 rounded border text-[11px] font-medium inline-flex items-center gap-1 hover:bg-muted disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" /> Clear
                          </button>
                        )}
                        {status === "draft" && canSubmit && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleSubmitFacilityWide(key);
                            }}
                            disabled={busy}
                            className="h-7 px-2 rounded border text-[11px] font-medium inline-flex items-center gap-1 hover:bg-muted disabled:opacity-50"
                          >
                            <Send className="h-3 w-3" /> Submit
                          </button>
                        )}
                      </>
                    )}
                    {isLocked && (
                      <>
                        <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                          <Clock className="h-3 w-3" />
                          {statusLabel[status]}
                        </span>
                        {/* Draft exists for new staff — submit directly to published rota */}
                        {showNewStaffDirectPublish && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handlePublishNewFwStaff(draftOnlyFwNurses);
                            }}
                            disabled={busy}
                            className="h-7 px-2 rounded border text-[11px] font-medium inline-flex items-center gap-1 bg-blue-600 hover:bg-blue-700 text-white border-blue-600 disabled:opacity-50"
                          >
                            <CheckCircle className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
                            {busy
                              ? "…"
                              : draftOnlyFwNurses.length === 1
                                ? `Submit for ${draftOnlyFwNurses[0].name.split(" ")[0]}`
                                : `Submit for ${draftOnlyFwNurses.length} staff`}
                          </button>
                        )}
                        {showNewStaffReviewSubmit && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleSubmitFacilityWide(key);
                            }}
                            disabled={busy}
                            className="h-7 px-2 rounded border text-[11px] font-medium inline-flex items-center gap-1 bg-blue-600 hover:bg-blue-700 text-white border-blue-600 disabled:opacity-50"
                          >
                            <Send className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
                            {busy
                              ? "..."
                              : draftOnlyFwNurses.length === 1
                                ? `Submit for ${draftOnlyFwNurses[0].name.split(" ")[0]}`
                                : `Submit for ${draftOnlyFwNurses.length} staff`}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {extraShifts.length > 0 && (
        <div className="mb-3 flex items-start gap-2.5 rounded-lg border border-orange-300 bg-orange-50 px-4 py-3 text-sm dark:border-orange-700 dark:bg-orange-950/30">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-orange-600 dark:text-orange-400" />
          <div>
            <p className="font-semibold text-orange-900 dark:text-orange-200">
              Extra shifts assigned to meet safety requirements
            </p>
            <p className="mt-0.5 text-xs text-orange-800 dark:text-orange-300">
              {extraShifts
                .map(
                  (e) =>
                    `${e.nurseName} (+${e.extraCount} extra shift${e.extraCount > 1 ? "s" : ""})`,
                )
                .join(" · ")}
            </p>
          </div>
        </div>
      )}

      {/* Gender mix: shifts with no male nurse, for the nurse manager to review. */}
      {noMaleWarning && noMaleShifts.length > 0 && (
        <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm dark:border-amber-800 dark:bg-amber-950/30">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-amber-900 dark:text-amber-200">
                {noMaleShifts.length} shift{noMaleShifts.length === 1 ? " has" : "s have"} no male
                nurse
              </p>
              <p className="mt-0.5 text-xs text-amber-800 dark:text-amber-300">
                Highlighted in the male : female rows below. Review and adjust the allocation where
                possible.
              </p>
              <button
                type="button"
                onClick={() => setShowNoMaleList((v) => !v)}
                className="mt-1.5 text-xs font-medium text-amber-900 underline underline-offset-2 dark:text-amber-200"
              >
                {showNoMaleList ? "Hide the list" : "Show the list"}
              </button>
              {showNoMaleList && (
                <ul className="mt-2 max-h-56 space-y-0.5 overflow-y-auto text-xs text-amber-900 dark:text-amber-200">
                  {[...noMaleShifts]
                    .sort(
                      (x, y) =>
                        x.date.localeCompare(y.date) ||
                        x.team.localeCompare(y.team) ||
                        x.code.localeCompare(y.code),
                    )
                    .map((g) => (
                      <li key={`${g.date}|${g.team}|${g.code}`}>
                        {new Date(`${g.date}T00:00:00`).toLocaleDateString("en-GB", {
                          weekday: "short",
                          day: "numeric",
                          month: "short",
                        })}{" "}
                        · {g.team} · {g.code}
                      </li>
                    ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {colourCoding && (
        <div className="mb-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          {(["male", "female"] as const).map((g) => (
            <span key={g} className="inline-flex items-center gap-1.5">
              <span className={cn("h-3 w-1 rounded-sm", GENDER_STYLE[g].dot)} />
              {GENDER_LABELS[g]}
            </span>
          ))}
          <span>· No bar: gender not recorded</span>
        </div>
      )}

      <Legend
        custom={[
          ...new Map(
            assignments
              .filter((a) => a.scheduled_shift && !(a.scheduled_shift.code in shiftStyles))
              .map((a) => [a.scheduled_shift!.code, a.scheduled_shift!]),
          ).values(),
        ]}
      />

      {/* Personal schedule banner */}
      {myOnly && (
        <div className="flex items-center gap-2 px-4 py-2.5 rounded-lg border bg-primary/5 border-primary/20 text-sm text-primary font-medium mb-2">
          <Lock className="h-4 w-4 shrink-0" />
          Showing your schedule only
        </div>
      )}

      {/* Rota table */}
      {isLoading ? (
        <div className="bg-card border rounded-xl shadow-soft overflow-hidden p-4 space-y-2">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : filteredNurses.length === 0 ? (
        <EmptyState
          icon={<CalendarDays className="h-6 w-6" />}
          title={searchQuery ? "No nurses match your search" : "No nurses to schedule"}
          description={
            searchQuery ? `No results for "${searchQuery}".` : "Add staff before generating a rota."
          }
          action={
            searchQuery ? (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="inline-flex items-center gap-2 h-9 px-3 rounded-md border text-sm hover:bg-muted"
              >
                <X className="h-4 w-4" /> Clear search
              </button>
            ) : (
              <Link
                to="/staff"
                className="inline-flex items-center gap-2 h-9 px-3 rounded-md bg-primary text-primary-foreground text-sm"
              >
                <Users className="h-4 w-4" /> Manage staff
              </Link>
            )
          }
        />
      ) : !hasSchedule ? (
        <EmptyState
          icon={<CalendarDays className="h-6 w-6" />}
          title={isNurseTier ? "Schedule not yet published" : "No schedule for this period"}
          description={
            isNurseTier
              ? "Your schedule for this period has not been published yet. Check back later."
              : canGenerate
                ? "The rota auto-generates on schedule (T-19, 19 days before the period starts). Use the button below only to trigger it early."
                : "The rota for this period hasn't been generated yet — it auto-generates on schedule (T-19, 19 days before the period starts). No action is needed."
          }
          action={
            canGenerate && effectiveFacility && selectedWard ? (
              <button
                type="button"
                onClick={openGenDialog}
                className="inline-flex items-center gap-2 h-9 px-3 rounded-md bg-primary text-primary-foreground text-sm"
              >
                <CalendarDays className="h-4 w-4" /> Generate Now (Admin Override)
              </button>
            ) : canScheduleNewStaff &&
              effectiveFacility &&
              selectedWard &&
              facilityHasCurrentSchedule &&
              unscheduledWardNurses.length > 0 ? (
              <button
                type="button"
                onClick={() => void handleGenerateForUnscheduled()}
                disabled={busy}
                className="inline-flex items-center gap-2 h-9 px-3 rounded-md bg-emerald-600 text-white text-sm hover:bg-emerald-700 disabled:opacity-50"
              >
                <CalendarDays className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} />
                {busy
                  ? "Generating..."
                  : unscheduledWardNurses.length === 1
                    ? `Generate for ${unscheduledWardNurses[0].name.split(" ")[0]}`
                    : `Generate for ${unscheduledWardNurses.length} staff`}
              </button>
            ) : canGenerate ? (
              <p className="text-xs text-muted-foreground">
                Select a facility and ward to generate early.
              </p>
            ) : undefined
          }
        />
      ) : (
        <div className="bg-card border rounded-xl shadow-soft overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="text-left font-semibold px-2 sm:px-3 py-3 sticky left-0 bg-muted/50 z-10 min-w-32 sm:min-w-40">
                    Nurse
                  </th>
                  <th className="hidden sm:table-cell text-left font-semibold px-2 py-3 min-w-24">
                    Ward
                  </th>
                  <th className="hidden sm:table-cell text-center font-semibold px-2 py-3 min-w-14">
                    Hrs
                  </th>
                  {days.map((dt) => {
                    const isWeekend = dt.getDay() === 0 || dt.getDay() === 6;
                    return (
                      <th
                        key={ymd(dt)}
                        className={cn(
                          "text-center font-semibold px-1 py-3 min-w-11",
                          isWeekend
                            ? "bg-red-50 text-red-700 dark:bg-red-950/30 dark:text-red-400"
                            : "",
                        )}
                      >
                        <div>{dt.toLocaleDateString("en", { weekday: "short" })}</div>
                        <div
                          className={cn(
                            "text-[10px] font-normal",
                            isWeekend ? "text-red-400" : "text-muted-foreground",
                          )}
                        >
                          {dt.getDate()}/{dt.getMonth() + 1}
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <WindowedRows rows={gridRows} colSpan={3 + days.length} />
            </table>
          </div>
          <div className="p-4 text-xs text-muted-foreground border-t flex items-center justify-between">
            <span>
              {isWindowLocked ? (
                <span
                  className={cn(
                    "inline-flex items-center gap-1",
                    windowLockStatus === "published"
                      ? "text-emerald-600 dark:text-emerald-400"
                      : windowLockStatus === "cno_approved"
                        ? "text-violet-600 dark:text-violet-400"
                        : "text-amber-600 dark:text-amber-400",
                  )}
                >
                  {windowLockStatus === "published" ? (
                    <Lock className="h-3 w-3" />
                  ) : (
                    <Clock className="h-3 w-3" />
                  )}
                  {windowLockStatus === "published" && "Published schedule — read only"}
                  {windowLockStatus === "cno_approved" &&
                    `Approved (${rotaApprover}) — use Approvals to publish or revert`}
                  {windowLockStatus === "submitted" &&
                    "Submitted for approval — use Approvals to return to draft if edits are needed"}
                </span>
              ) : pastPeriod ? (
                "Past rota period · read only."
              ) : (
                "Click a cell to cycle shifts · Drag a shift onto another nurse's same-day cell to swap."
              )}
            </span>
            <span>
              {filteredNurses.length} staff · {filteredAssignmentCount} assignments
            </span>
          </div>
        </div>
      )}

      {/* Shift picker — appears when a draft cell is clicked */}
      {shiftPicker && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setShiftPicker(null)} />
          <div
            className="fixed z-50 flex gap-1 rounded-lg border bg-card p-1.5 shadow-lg"
            style={{ left: shiftPicker.x, top: shiftPicker.y }}
          >
            {(
              assignments.find((a) => a.id === shiftPicker.existingId)?.configured_edit?.shifts ??
              ["M", "N", "NC", "MWC", "OFF"].map((code) => ({ code, name: code }))
            ).map(({ code: s, name }) => (
              <button
                key={s}
                type="button"
                onClick={() => applyShift(s as ShiftCode)}
                title={name}
                className={cn(
                  "min-w-9.5 rounded border px-2 py-1 text-[11px] font-bold transition hover:opacity-75",
                  shiftClass(s),
                )}
              >
                {s}
              </button>
            ))}
            {assignments.find((a) => a.id === shiftPicker.existingId)?.configured_edit?.error && (
              <span className="text-xs text-amber-700 p-2">
                Saved role shift choices unavailable
              </span>
            )}
          </div>
        </>
      )}

      {/* Auto-generate dialog */}
      <Dialog
        open={genOpen}
        onOpenChange={(open) => {
          setGenOpen(open);
          if (!open) {
            setGenPendingLeaves([]);
          }
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Generate {periodLabel} schedule</DialogTitle>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {/* Facility + ward summary — pre-selected from chips, not editable here */}
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-muted/60 border text-sm">
              <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="font-medium">{genForm.facility}</span>
              <span className="text-muted-foreground">·</span>
              <span>{genForm.ward}</span>
            </div>

            <div>
              <p className="block text-sm font-medium mb-1.5">Rota period</p>
              <p className="h-9 px-3 flex items-center rounded-md border bg-muted/40 text-sm">
                {periodLabel}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {startDate.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} –{" "}
                {endDate.toLocaleDateString("en-GB", {
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                })}{" "}
                · {periodDays} days. Use the month navigation to choose another period.
              </p>
            </div>
          </div>

          {/* Pending leave warning — hard block, no bypass */}
          {genPendingLeaves.length > 0 && (
            <div className="rounded-md border border-red-300 bg-red-50 dark:bg-red-950/20 dark:border-red-700 p-3 text-xs space-y-2">
              <p className="font-semibold text-red-800 dark:text-red-300 flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                Cannot generate — {genPendingLeaves.length} pending leave request
                {genPendingLeaves.length > 1 ? "s" : ""} in this period
              </p>
              <ul
                className="space-y-0.5 text-red-700 dark:text-red-400 overflow-y-auto pr-1 transition-all"
                style={{ maxHeight: showAllLeaves ? "20rem" : "8rem" }}
              >
                {genPendingLeaves.map((l, i) => (
                  <li key={i}>
                    • {l.name} —{" "}
                    {new Date(l.from.slice(0, 10) + "T00:00:00").toLocaleDateString("en-GB", {
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                    })}
                    {l.from.slice(0, 10) !== l.to.slice(0, 10) && (
                      <>
                        {" → "}
                        {new Date(l.to.slice(0, 10) + "T00:00:00").toLocaleDateString("en-GB", {
                          day: "numeric",
                          month: "short",
                          year: "numeric",
                        })}
                      </>
                    )}
                  </li>
                ))}
              </ul>
              {genPendingLeaves.length > 5 && (
                <button
                  type="button"
                  onClick={() => setShowAllLeaves((v) => !v)}
                  className="text-red-600 dark:text-red-400 underline underline-offset-2 hover:no-underline"
                >
                  {showAllLeaves ? "See less" : `See ${genPendingLeaves.length - 5} more…`}
                </button>
              )}
              {isAdmin && (
                <p className="text-red-600 dark:text-red-500">
                  Each pending request must be <strong>Approved</strong> or{" "}
                  <strong>Rejected</strong> before the schedule can be generated, so the system
                  knows whether to mark those days as leave or keep the nurse on shift.
                </p>
              )}
              {isAdmin ? (
                <Link
                  to="/leave"
                  onClick={() => {
                    setGenOpen(false);
                    setGenPendingLeaves([]);
                  }}
                  className="inline-flex items-center gap-1.5 h-7 px-3 rounded-md bg-red-600 hover:bg-red-700 text-white text-xs font-medium"
                >
                  Go to Leave requests
                </Link>
              ) : (
                <p className="text-red-700 dark:text-red-400 font-medium">
                  Contact the matron to approve or reject these leave requests before the rota can
                  be generated.
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            <DialogClose asChild>
              <button type="button" className="h-9 px-4 rounded-md border text-sm hover:bg-muted">
                Cancel
              </button>
            </DialogClose>
            <button
              type="button"
              onClick={handleGenerate}
              disabled={!genForm.startDate || busy || genPendingLeaves.length > 0}
              className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Wand2 className="h-4 w-4" />
              Generate
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Facility-wide generation dialog */}
      <Dialog
        open={fwDialogOpen}
        onOpenChange={(open) => {
          setFwDialogOpen(open);
          if (!open) setFwPendingLeaves([]);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              Generate{" "}
              {{
                matron: "Matron",
                head: "Coverage Nurse",
                porter: "Porter",
                intern: "Nurse Intern",
              }[fwRoleGroup ?? "matron"] ?? ""}{" "}
              schedule
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-muted/60 border text-sm">
              <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="font-medium">{effectiveFacility}</span>
              <span className="text-muted-foreground">·</span>
              <span>
                {{
                  matron: "Matron",
                  head: "Coverage Nurse",
                  porter: "Porter",
                  intern: "Nurse Intern",
                }[fwRoleGroup ?? "matron"] ?? ""}
              </span>
            </div>

            <div>
              <p className="block text-sm font-medium mb-1.5">Rota period</p>
              <p className="h-9 px-3 flex items-center rounded-md border bg-muted/40 text-sm">
                {periodLabel}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {startDate.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} –{" "}
                {endDate.toLocaleDateString("en-GB", {
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                })}{" "}
                · {periodDays} days. Use the month navigation to choose another period.
              </p>
            </div>

            {fwRoleGroup === "intern" && (
              <label
                className={cn(
                  "flex items-start gap-2.5 select-none",
                  internsAreScheduled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                )}
              >
                <input
                  type="checkbox"
                  checked={fwRotateInterns}
                  disabled={internsAreScheduled}
                  onChange={(e) => setFwRotateInterns(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border accent-primary disabled:cursor-not-allowed"
                />
                <span className="text-sm">
                  <span className="font-medium">Rotate intern departments</span>
                  <span className="block text-xs text-muted-foreground mt-0.5">
                    {internsAreScheduled
                      ? "Intern schedule is already in the approval pipeline — rotation applies on the next period."
                      : "Automatically move each intern to their next assigned ward for this rota period."}
                  </span>
                </span>
              </label>
            )}
          </div>

          {/* Pending leave warning for role group — hard block */}
          {fwPendingLeaves.length > 0 && (
            <div className="rounded-md border border-red-300 bg-red-50 dark:bg-red-950/20 dark:border-red-700 p-3 text-xs space-y-2">
              <p className="font-semibold text-red-800 dark:text-red-300 flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                Cannot generate — {fwPendingLeaves.length} pending leave request
                {fwPendingLeaves.length > 1 ? "s" : ""} in this period
              </p>
              <ul
                className="space-y-0.5 text-red-700 dark:text-red-400 overflow-y-auto pr-1 transition-all"
                style={{ maxHeight: showAllFwLeaves ? "20rem" : "8rem" }}
              >
                {fwPendingLeaves.map((l, i) => (
                  <li key={i}>
                    • {l.name} —{" "}
                    {new Date(l.from.slice(0, 10) + "T00:00:00").toLocaleDateString("en-GB", {
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                    })}
                    {l.from.slice(0, 10) !== l.to.slice(0, 10) && (
                      <>
                        {" → "}
                        {new Date(l.to.slice(0, 10) + "T00:00:00").toLocaleDateString("en-GB", {
                          day: "numeric",
                          month: "short",
                          year: "numeric",
                        })}
                      </>
                    )}
                  </li>
                ))}
              </ul>
              {fwPendingLeaves.length > 5 && (
                <button
                  type="button"
                  onClick={() => setShowAllFwLeaves((v) => !v)}
                  className="text-red-600 dark:text-red-400 underline underline-offset-2 hover:no-underline"
                >
                  {showAllFwLeaves ? "See less" : `See ${fwPendingLeaves.length - 5} more…`}
                </button>
              )}
              {isAdmin && (
                <p className="text-red-600 dark:text-red-500">
                  Each pending request must be <strong>Approved</strong> or{" "}
                  <strong>Rejected</strong> before the schedule can be generated.
                </p>
              )}
              {isAdmin ? (
                <Link
                  to="/leave"
                  onClick={() => {
                    setFwDialogOpen(false);
                    setFwPendingLeaves([]);
                  }}
                  className="inline-flex items-center gap-1.5 h-7 px-3 rounded-md bg-red-600 hover:bg-red-700 text-white text-xs font-medium"
                >
                  Go to Leave requests
                </Link>
              ) : (
                <p className="text-red-700 dark:text-red-400 font-medium">
                  Contact the <strong>Matron</strong> to <strong>Approve</strong> or{" "}
                  <strong>Reject</strong> these leave requests before the rota can be generated.
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            <DialogClose asChild>
              <button type="button" className="h-9 px-4 rounded-md border text-sm hover:bg-muted">
                Cancel
              </button>
            </DialogClose>
            <button
              type="button"
              onClick={handleGenerateFacilityWide}
              disabled={!fwStartDate || busy || fwPendingLeaves.length > 0}
              className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Wand2 className="h-4 w-4" />
              Generate
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Legend({ custom = [] }: { custom?: ScheduledShift[] }) {
  const items: { code: string; label: string; time: string }[] = [
    { code: "M", label: "Morning", time: "08:00–17:00" },
    { code: "N", label: "Night", time: "17:00–08:00" },
    { code: "NC", label: "Night Coverage", time: "17:00–08:00" },
    { code: "MWC", label: "Morning Weekend Coverage", time: "08:00–17:00" },
    { code: "OFF", label: "Off", time: "" },
    { code: "LEAVE", label: "Leave", time: "" },
    ...custom.map((d) => ({ code: d.code, label: d.name, time: `${d.start}–${d.end}` })),
  ];
  return (
    <div className="flex flex-wrap items-center gap-2 mb-3 text-xs">
      {items.map((i) => (
        <span
          key={i.code}
          className={cn(
            "inline-flex items-center gap-1.5 px-2 py-1 rounded border",
            shiftClass(i.code),
          )}
        >
          <span className="font-bold">{i.code}</span> {i.label}
          {i.time && <span className="opacity-60">{i.time}</span>}
        </span>
      ))}
    </div>
  );
}
