/* eslint-disable prettier/prettier */
import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@/components/PageHeader";
import {
  FileCheck2,
  CheckCircle2,
  XCircle,
  Clock,
  Send,
  BookOpen,
  FileSpreadsheet,
  FileDown,
  Undo2,
  CalendarRange,
  AlertTriangle,
  ClipboardList,
} from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { Modal } from "./staff";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import {
  assessCoverageGaps,
  assessScheduleStaffing,
  shortfallSummary,
  type StaffingAssignment,
} from "@/lib/schedule-staffing";
import { scheduleExportDefinitions } from "@/lib/schedule-export";
import type { AssignmentDefinition } from "@/lib/assignment-shift-definition";
import { useAuth } from "@/lib/auth-context";
import { rememberRotaPeriod, rotaPeriodEndFor } from "@/lib/rota-window";
import { printRowsAoa, printRowsHtml } from "@/lib/rota-teams";
import { toast } from "sonner";
import { useState, useMemo } from "react";
import { cn } from "@/lib/utils";
import { isNADayType } from "@/lib/auto-schedule";
import { isGlobalHead, isInternType, isMatron, isPorterType } from "@/lib/role-groups";
import { FacilityChips } from "@/components/FacilityChips";
import { xlsWorkbook, xlsAddAoaSheet, xlsAddJsonSheet, xlsDownload } from "@/lib/excel-export";
import { Pagination, usePagination } from "@/components/Pagination";

export const Route = createFileRoute("/_app/approvals")({
  head: () => ({
    meta: [
      { title: "Approvals — Nurses Rota" },
      {
        name: "description",
        content: "Rota approval workflow: Draft → Submitted → Approved → Published.",
      },
    ],
  }),
  component: ApprovalsPage,
});

type PendingRow = Omit<StaffingAssignment, "shift"> & {
  id: string;
  shift_date: string;
  status: string;
  nurse_id: string;
  ward: string | null;
  shift: string | null;
  period_start?: string | null;
  period_end?: string | null;
};

type WindowStatus = "draft" | "submitted" | "cno_approved" | "published";
type FacilityWideGroup = "matron" | "head" | "porter" | "intern" | "naday";

type RotaWindow = {
  startDate: string;
  endDate: string;
  status: WindowStatus;
  assignmentCount: number;
  nurseCount: number;
  ward: string | null;
  facility: string | null;
  roleGroup: FacilityWideGroup | null;
};

type ApprovalStep = { key: string; label: string; status: string };

const STEPS: ApprovalStep[] = [
  { key: "draft", label: "Draft", status: "draft" },
  { key: "submitted", label: "Submitted", status: "submitted" },
  // Shown as the approving role at this hospital (see approvedStep below).
  { key: "cno_approved", label: "Approved", status: "cno_approved" },
  { key: "published", label: "Published", status: "published" },
];

function dominantStatus(statuses: string[]): WindowStatus {
  if (statuses.includes("published")) return "published";
  if (statuses.includes("cno_approved")) return "cno_approved";
  if (statuses.includes("submitted")) return "submitted";
  return "draft";
}

function roleGroupOf(role: string, facility?: string | null): FacilityWideGroup | null {
  if (isMatron(role, facility)) return "matron";
  if (isGlobalHead(role, facility)) return "head";
  if (isPorterType(role, facility)) return "porter";
  if (isInternType(role, facility)) return "intern";
  if (isNADayType(role)) return "naday";
  return null;
}

function groupIntoWindows(
  rows: PendingRow[],
  nurseToFacility: Map<string, string | null>,
  nurseToRole: Map<string, string>,
): RotaWindow[] {
  if (!rows.length) return [];

  // Group by facility + ward (for ward nurses) or facility + roleGroup (for facility-wide nurses).
  const byKey = new Map<string, PendingRow[]>();
  const keyMeta = new Map<
    string,
    { ward: string | null; facility: string | null; roleGroup: FacilityWideGroup | null }
  >();

  for (const row of rows) {
    const fac = nurseToFacility.get(row.nurse_id) ?? null;
    let key: string;
    let ward: string | null;
    let roleGroup: FacilityWideGroup | null = null;

    if (row.ward !== null) {
      ward = row.ward;
      key = `${fac ?? "__NONE__"}|ward|${row.ward}`;
    } else {
      ward = null;
      const role = nurseToRole.get(row.nurse_id) ?? "";
      roleGroup = roleGroupOf(role, fac);
      key = `${fac ?? "__NONE__"}|fw|${roleGroup ?? "other"}`;
    }

    if (!byKey.has(key)) {
      byKey.set(key, []);
      keyMeta.set(key, { ward, facility: fac, roleGroup });
    }
    byKey.get(key)!.push(row);
  }

  const windows: RotaWindow[] = [];
  for (const [key, keyRows] of byKey) {
    const { ward, facility, roleGroup } = keyMeta.get(key)!;
    const sorted = [...keyRows].sort((a, b) => a.shift_date.localeCompare(b.shift_date));
    let cluster: PendingRow[] = [sorted[0]];

    for (let i = 1; i < sorted.length; i++) {
      const prev = cluster[cluster.length - 1];
      const diff = Math.round(
        (new Date(sorted[i].shift_date).getTime() - new Date(prev.shift_date).getTime()) / 86400000,
      );
      // Consecutive periods share no date gap, so diff alone won't split them.
      const spanDays = Math.round(
        (new Date(sorted[i].shift_date).getTime() - new Date(cluster[0].shift_date).getTime()) /
          86400000,
      );
      // Rows carry their rota period when the hospital is known; otherwise split
      // at a data gap or a full legacy 28-day span.
      const newPeriod =
        sorted[i].period_start && cluster[0].period_start
          ? sorted[i].period_start !== cluster[0].period_start
          : spanDays >= 28;
      if (diff > 14 || newPeriod) {
        windows.push(makeWindow(cluster, ward, facility, roleGroup));
        cluster = [];
      }
      cluster.push(sorted[i]);
    }
    if (cluster.length) windows.push(makeWindow(cluster, ward, facility, roleGroup));
  }

  return windows.sort(
    (a, b) =>
      b.startDate.localeCompare(a.startDate) ||
      (a.facility ?? "").localeCompare(b.facility ?? "") ||
      (a.ward ?? a.roleGroup ?? "").localeCompare(b.ward ?? b.roleGroup ?? ""),
  );
}

function makeWindow(
  rows: PendingRow[],
  ward: string | null,
  facility: string | null,
  roleGroup: FacilityWideGroup | null,
): RotaWindow {
  const dates = rows.map((r) => r.shift_date).sort();
  const period = rows.find((r) => r.period_start);
  rememberRotaPeriod(period?.period_start, period?.period_end);
  return {
    startDate: period?.period_start ?? dates[0],
    endDate: dates[dates.length - 1],
    status: dominantStatus(rows.map((r) => r.status)),
    assignmentCount: rows.length,
    nurseCount: new Set(rows.map((r) => r.nurse_id)).size,
    ward,
    facility,
    roleGroup,
  };
}

function winKey(win: RotaWindow): string {
  return `${win.startDate}|${win.facility ?? ""}|${win.ward ?? win.roleGroup ?? ""}`;
}

function fmtDate(d: string) {
  return new Date(d.slice(0, 10) + "T00:00:00").toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function scheduleEndDate(startDate: string): string {
  return rotaPeriodEndFor(startDate);
}

function dateRange(start: string, end: string): string[] {
  const out: string[] = [];
  const cur = new Date(start.slice(0, 10) + "T00:00:00");
  const endDt = new Date(end.slice(0, 10) + "T00:00:00");
  while (cur <= endDt) {
    const y = cur.getFullYear();
    const m = String(cur.getMonth() + 1).padStart(2, "0");
    const d = String(cur.getDate()).padStart(2, "0");
    out.push(`${y}-${m}-${d}`);
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

const FW_LABELS: Record<FacilityWideGroup, string> = {
  matron: "Matron",
  head: "Coverage Nurse",
  porter: "Porter",
  intern: "Nurse Intern",
  naday: "Nursing Assistant - Day",
};

const STATUS_LABELS: Record<WindowStatus, string> = {
  draft: "Draft",
  // Shown as "Awaiting {approver} Approval" (see statusLabel below).
  submitted: "Awaiting Approval",
  cno_approved: "Awaiting Publication",
  published: "Published",
};

const STATUS_COLORS: Record<WindowStatus, string> = {
  draft: "bg-muted text-muted-foreground border-border",
  submitted: "bg-amber-100 text-amber-800 border-amber-200",
  cno_approved: "bg-violet-100 text-violet-800 border-violet-200",
  published: "bg-emerald-100 text-emerald-800 border-emerald-200",
};

function ApprovalsPage() {
  const {
    user,
    isAdmin,
    activeRole,
    nurseFacility,
    canApproveRota,
    canPublishRota,
    canRevertPublished,
    canGrantRotaEditAccess,
    approverName,
  } = useAuth();
  // Who approves rotas and decides edit access at this hospital (e.g. "CNO").
  const rotaApprover = approverName("approve_rota");
  const editAccessApprover = approverName("grant_rota_edit_access");
  const approvedStep = rotaApprover === "CNO" ? "CNO" : "Approved";
  const statusLabel = (status: WindowStatus) =>
    status === "submitted" ? `Awaiting ${rotaApprover} Approval` : STATUS_LABELS[status];
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [showAllPeriods, setShowAllPeriods] = useState(false);
  const [tab, setTab] = useState<"rota" | "edit-access">("rota");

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

  // Admin and CNO see all facilities; other roles are locked to their own.
  const lockedFacility = isAdmin || activeRole === "cno" ? null : (nurseFacility ?? null);
  const [selectedFacility, setSelectedFacility] = useState<string>(lockedFacility ?? "");

  const canPublish = canPublishRota;

  // Includes staff removed from the rota: their worked days stay in each window
  // and move through approval with everyone else's.
  const { data: allNurses = [] } = useQuery({
    queryKey: ["nurses", "with-left"],
    queryFn: () =>
      api.get<
        {
          id: string;
          name: string;
          role: string;
          ward: string | null;
          facility: string | null;
          left_on?: string | null;
        }[]
      >("/nurses?include_inactive=true"),
  });

  const { data: rows = [], isLoading } = useQuery({
    queryKey: ["approvals"],
    queryFn: async () => {
      const sixAgo = new Date();
      sixAgo.setMonth(sixAgo.getMonth() - 3);
      const threeAhead = new Date();
      threeAhead.setMonth(threeAhead.getMonth() + 3);
      const ymd = (d: Date) => {
        const m = String(d.getMonth() + 1).padStart(2, "0");
        const day = String(d.getDate()).padStart(2, "0");
        return `${d.getFullYear()}-${m}-${day}`;
      };
      return api.get<PendingRow[]>(
        `/shift-assignments?from=${ymd(sixAgo)}&to=${ymd(threeAhead)}&limit=50000&include_shift_definition=true&include_staffing_definition=true&include_period=true`,
      );
    },
  });

  // nurse_id → facility / role maps (built once from allNurses).
  const nurseToFacility = useMemo(
    () => new Map(allNurses.map((n) => [n.id, n.facility])),
    [allNurses],
  );
  const nurseToRole = useMemo(() => new Map(allNurses.map((n) => [n.id, n.role])), [allNurses]);

  // ── HR edit-access request review ────────────────────────────────────────
  // Full history (not just Pending) so HR can always see who requested edit
  // access, when, and how it was decided — tracked in its own tab rather
  // than a card that disappears once a request is resolved.
  type EditRequest = {
    id: string;
    facility: string;
    ward: string | null;
    role_group: string | null;
    period_start: string;
    period_end: string;
    requested_by_name: string | null;
    reason: string;
    status: "Pending" | "Approved" | "Declined" | "Expired";
    created_at: string;
    reviewed_at: string | null;
    review_note: string | null;
  };
  const { data: allEditRequests = [] } = useQuery<EditRequest[]>({
    queryKey: ["rota-edit-requests-all"],
    enabled: canGrantRotaEditAccess,
    queryFn: () => api.get<EditRequest[]>("/rota-edit-requests"),
  });
  const pendingEditRequestCount = allEditRequests.filter((r) => r.status === "Pending").length;
  const [decidingEditRequest, setDecidingEditRequest] = useState<string | null>(null);
  const [decliningEditReq, setDecliningEditReq] = useState<EditRequest | null>(null);
  const [declineEditReason, setDeclineEditReason] = useState("");
  const [editReqPage, setEditReqPage] = useState(1);
  const [editReqPageSize, setEditReqPageSize] = useState(20);

  // Edit-access tab filters — status, facility, and rota period.
  const [editReqStatusFilter, setEditReqStatusFilter] = useState<
    "all" | "Pending" | "Approved" | "Declined" | "Expired"
  >("all");
  const [editReqFacilityFilter, setEditReqFacilityFilter] = useState("");
  const [editReqPeriodFilter, setEditReqPeriodFilter] = useState("");

  const editReqPeriods = useMemo(
    () =>
      [...new Set(allEditRequests.map((r) => r.period_start))].sort((a, b) => b.localeCompare(a)),
    [allEditRequests],
  );

  const filteredEditRequests = useMemo(
    () =>
      allEditRequests.filter(
        (r) =>
          (editReqStatusFilter === "all" || r.status === editReqStatusFilter) &&
          (!editReqFacilityFilter || r.facility === editReqFacilityFilter) &&
          (!editReqPeriodFilter || r.period_start === editReqPeriodFilter),
      ),
    [allEditRequests, editReqStatusFilter, editReqFacilityFilter, editReqPeriodFilter],
  );

  const { pageItems: editReqPageItems, totalPages: editReqTotalPages } = usePagination(
    filteredEditRequests,
    editReqPageSize,
    editReqPage,
  );

  async function decideEditRequest(
    req: EditRequest,
    status: "Approved" | "Declined",
    reviewNote?: string,
  ) {
    setDecidingEditRequest(req.id);
    try {
      const result = await api.patch<{ autoSubmit?: { submitted: boolean; reason?: string } }>(
        `/rota-edit-requests/${req.id}`,
        { status, review_note: reviewNote ?? null },
      );
      if (status === "Approved") {
        toast.success(`Edit access granted to ${req.requested_by_name ?? "the head nurse"}`);
      } else if (result.autoSubmit?.submitted) {
        toast.success("Declined — the draft rota was auto-submitted for review");
      } else {
        toast.success("Declined");
      }
      qc.invalidateQueries({ queryKey: ["rota-edit-requests-all"] });
      qc.invalidateQueries({ queryKey: ["approvals"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to decide request");
    } finally {
      setDecidingEditRequest(null);
    }
  }

  const EDIT_REQ_STATUS_COLORS: Record<EditRequest["status"], string> = {
    Pending: "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/30 dark:text-amber-400",
    Approved:
      "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/30 dark:text-emerald-400",
    Declined: "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/30 dark:text-red-400",
    Expired:
      "bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800/40 dark:text-slate-400",
  };

  const windows = useMemo(
    () => groupIntoWindows(rows, nurseToFacility, nurseToRole),
    [rows, nurseToFacility, nurseToRole],
  );

  // Precompute per-window metadata (extraStaff). Facility is now on the window itself.
  const windowMeta = useMemo(() => {
    return new Map(
      windows.map((win) => {
        // For facility-wide cards, scope to only the nurses in that role group.
        let facilityNurses = allNurses.filter((n) => n.facility === win.facility);
        if (win.ward === null && win.roleGroup) {
          facilityNurses = facilityNurses.filter(
            (n) => roleGroupOf(n.role, win.facility) === win.roleGroup,
          );
        }
        const facilityIdSet = new Set(facilityNurses.map((n) => n.id));
        const winRows = rows.filter(
          (r) =>
            r.shift_date >= win.startDate &&
            r.shift_date <= win.endDate &&
            facilityIdSet.has(r.nurse_id) &&
            (win.ward !== null ? r.ward === win.ward : r.ward === null),
        );
        const winNurseIds = new Set(winRows.map((r) => r.nurse_id));
        const winNurses = allNurses.filter((n) => winNurseIds.has(n.id));

        const winShiftCounts = new Map<string, number>();
        for (const r of winRows) {
          if (r.shift && r.shift !== "OFF" && r.shift !== "LEAVE")
            winShiftCounts.set(r.nurse_id, (winShiftCounts.get(r.nurse_id) ?? 0) + 1);
        }
        const byRole = new Map<string, string[]>();
        for (const n of winNurses) {
          const g = byRole.get(n.role) ?? [];
          g.push(n.id);
          byRole.set(n.role, g);
        }
        const extraStaff: { name: string; extra: number }[] = [];
        for (const ids of byRole.values()) {
          const counts = ids.map((id) => winShiftCounts.get(id) ?? 0);
          const baseline = Math.min(...counts);
          for (const id of ids) {
            const diff = (winShiftCounts.get(id) ?? 0) - baseline;
            if (diff > 0) {
              const nurse = winNurses.find((n) => n.id === id);
              if (nurse) extraStaff.push({ name: nurse.name, extra: diff });
            }
          }
        }

        const staffing = win.ward
          ? assessScheduleStaffing(
              winRows.map((row) => ({ ...row, shift: row.shift ?? "OFF" })),
              dateRange(win.startDate, scheduleEndDate(win.startDate)),
            )
          : null;
        return [winKey(win), { extraStaff, staffing }] as const;
      }),
    );
  }, [windows, rows, allNurses]);

  // Facilities that have at least one window — derived directly from window objects.
  const availableFacilities = useMemo(
    () => [...new Set(windows.map((w) => w.facility).filter((f): f is string => !!f))].sort(),
    [windows],
  );

  // Auto-select first available facility when data loads (admin only — non-admins are locked).
  const effectiveFacility =
    selectedFacility ||
    (lockedFacility ?? (availableFacilities.length > 0 ? availableFacilities[0] : ""));

  // Windows that belong to the selected facility.
  const facilityWindows = useMemo(() => {
    if (!effectiveFacility) return windows;
    return windows.filter((win) => win.facility === effectiveFacility);
  }, [windows, effectiveFacility]);

  // Non-published windows (submitted / approved_*) all need to appear in approvals
  // regardless of how many periods are active for the same ward simultaneously.
  // Published windows are deduplicated per ward (older ones belong in Reports) and
  // are removed once their end date is more than 14 days in the past.
  const currentPeriodWindows = useMemo(() => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 14);
    const cutoffYmd = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, "0")}-${String(cutoff.getDate()).padStart(2, "0")}`;

    const latestPublishedByWard = new Map<string, RotaWindow>();
    const nonPublished: RotaWindow[] = [];

    for (const win of facilityWindows) {
      // Drafts aren't part of the approval workflow yet — submission only happens
      // from the Rota page, so a draft never appears here until it's submitted.
      if (win.status === "draft") continue;
      if (win.status === "published") {
        if (win.endDate < cutoffYmd) continue; // archived — show in Reports only
        const wardKey = `${win.facility ?? ""}|${win.ward ?? win.roleGroup ?? "__COVERAGE__"}`;
        const existing = latestPublishedByWard.get(wardKey);
        if (!existing || win.startDate > existing.startDate) {
          latestPublishedByWard.set(wardKey, win);
        }
      } else {
        // Every submitted / approved period belongs in approvals.
        nonPublished.push(win);
      }
    }

    return [...latestPublishedByWard.values(), ...nonPublished];
  }, [facilityWindows]);

  // Group current-period windows by period start, newest first.
  const windowsByPeriod = useMemo(() => {
    const map = new Map<string, RotaWindow[]>();
    for (const win of currentPeriodWindows) {
      const arr = map.get(win.startDate) ?? [];
      arr.push(win);
      map.set(win.startDate, arr);
    }
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [currentPeriodWindows]);

  // ── DB actions ─────────────────────────────────────────────────────────────

  type AssignStatus = "draft" | "submitted" | "cno_approved" | "published";

  // Scope a status update to nurses who belong to win.facility (+ ward filter).
  async function scopedStatusUpdate(
    win: RotaWindow,
    toStatus: AssignStatus,
    fromStatus?: AssignStatus,
    neqStatus?: AssignStatus,
  ): Promise<string | null> {
    let candidates = allNurses.filter((n) => n.facility === win.facility);
    // For facility-wide role group cards, narrow to just that group's nurses.
    if (win.ward === null && win.roleGroup) {
      candidates = candidates.filter((n) => roleGroupOf(n.role, win.facility) === win.roleGroup);
    }
    const facilityIds = candidates.map((n) => n.id);
    if (!facilityIds.length) return null;
    try {
      const qs = new URLSearchParams({
        nurse_ids: facilityIds.join(","),
        shift_date_from: win.startDate,
        shift_date_to: win.endDate,
      });
      if (win.ward !== null) qs.set("ward", win.ward);
      else qs.set("ward_null", "true");
      if (fromStatus) qs.set("status", fromStatus);
      if (neqStatus) qs.set("neq_status", neqStatus);
      await api.patch(`/shift-assignments?${qs}`, { status: toStatus });
    } catch (e) {
      return e instanceof Error ? e.message : "Update failed";
    }
    return null;
  }

  type AssignmentStatus = "draft" | "submitted" | "cno_approved" | "published";

  async function advance(win: RotaWindow, nextStatus: AssignmentStatus) {
    setBusy(winKey(win));
    // Every stage transition (including publish) filters on the window's
    // current status — the backend classifies exactly this (status,
    // filterStatus) pair to pick the right capability check, see
    // routes/shift-assignments.js.
    const err = await scopedStatusUpdate(win, nextStatus, win.status);
    setBusy(null);
    if (err) return toast.error(err);
    const targetLabel =
      win.ward ?? (win.roleGroup ? FW_LABELS[win.roleGroup] : "Facility-Wide Staff");
    await api
      .post("/audit-logs", {
        actor_id: user?.id,
        actor_name: user?.email ?? null,
        action:
          nextStatus === "published"
            ? "Rota published"
            : `Rota approved (${nextStatus.replace(/_/g, " ")})`,
        target: `${targetLabel} · ${fmtDate(win.startDate)} → ${fmtDate(win.endDate)}`,
      })
      .catch(() => {});
    api
      .post("/rota-transitions", {
        facility: win.facility,
        ward: win.ward ?? null,
        role_group: win.roleGroup ?? null,
        period_start: win.startDate,
        period_end: win.endDate,
        status: nextStatus,
        actor_id: user?.id,
        actor_name: user?.email ?? null,
      })
      .catch(() => {});
    if (nextStatus === "published") {
      const nextStart = scheduleEndDate(win.startDate);
      const nextStartDt = new Date(nextStart + "T00:00:00");
      nextStartDt.setDate(nextStartDt.getDate() + 1);
      const deadlineDt = new Date(nextStartDt);
      deadlineDt.setDate(deadlineDt.getDate() - 14);
      toast.success(
        `Rota published! Next rota (from ${fmtDate(nextStartDt.toISOString().slice(0, 10))}) must be approved by ${fmtDate(deadlineDt.toISOString().slice(0, 10))}.`,
        { duration: 8000 },
      );
      // Rotate interns to their next ward when the intern rota is published.
      if (win.roleGroup === "intern" && win.facility) {
        await api.post("/nurses/rotate-interns", { facility: win.facility }).catch(() => {});
        qc.invalidateQueries({ queryKey: ["nurses"] });
      }
    } else {
      toast.success("Approved — moving to next step");
    }
    qc.invalidateQueries({ queryKey: ["approvals"] });
    qc.invalidateQueries({ queryKey: ["assignments"] });
    qc.invalidateQueries({ queryKey: ["rota-reminder"] });
  }

  async function reject(win: RotaWindow) {
    if (!confirm("Return this rota to draft? The submitter will need to resubmit.")) return;
    const fromStatus = win.status;
    setBusy(winKey(win));
    const err = await scopedStatusUpdate(win, "draft", fromStatus);
    setBusy(null);
    if (err) return toast.error(err);
    const rejectLabel =
      win.ward ?? (win.roleGroup ? FW_LABELS[win.roleGroup] : "Facility-Wide Staff");
    await api
      .post("/audit-logs", {
        actor_id: user?.id,
        actor_name: user?.email ?? null,
        action: `Rota returned to draft (was: ${fromStatus.replace(/_/g, " ")})`,
        target: `${rejectLabel} · ${fmtDate(win.startDate)} → ${fmtDate(win.endDate)}`,
      })
      .catch(() => {});
    api
      .post("/rota-transitions", {
        facility: win.facility,
        ward: win.ward ?? null,
        role_group: win.roleGroup ?? null,
        period_start: win.startDate,
        period_end: win.endDate,
        status: "draft",
        event_type: "revert",
        actor_id: user?.id,
        actor_name: user?.email ?? null,
      })
      .catch(() => {});
    toast.success("Returned to draft");
    qc.invalidateQueries({ queryKey: ["approvals"] });
    qc.invalidateQueries({ queryKey: ["assignments"] });
  }

  async function revertPublished(win: RotaWindow) {
    if (
      !confirm(
        "Unpublish this rota and return it to Draft?\n\nThe schedule data is kept exactly as published. You can edit it or auto-generate a new schedule from the Rota page.",
      )
    )
      return;
    setBusy(winKey(win));
    const err = await scopedStatusUpdate(win, "draft", "published");
    setBusy(null);
    if (err) return toast.error(err);
    const revertLabel =
      win.ward ?? (win.roleGroup ? FW_LABELS[win.roleGroup] : "Facility-Wide Staff");
    await api
      .post("/audit-logs", {
        actor_id: user?.id,
        actor_name: user?.email ?? null,
        action: "Unpublished rota — returned to Draft",
        target: `${revertLabel} · ${fmtDate(win.startDate)} → ${fmtDate(win.endDate)}`,
      })
      .catch(() => {});
    api
      .post("/rota-transitions", {
        facility: win.facility,
        ward: win.ward ?? null,
        role_group: win.roleGroup ?? null,
        period_start: win.startDate,
        period_end: win.endDate,
        status: "draft",
        event_type: "revert",
        actor_id: user?.id,
        actor_name: user?.email ?? null,
      })
      .catch(() => {});
    toast.success("Rota unpublished — schedule is unchanged and now editable");
    qc.invalidateQueries({ queryKey: ["approvals"] });
    qc.invalidateQueries({ queryKey: ["assignments"] });
  }

  async function fetchWindowData(win: RotaWindow) {
    // Use the actual last date in the window cluster, not just the period end — newly-added staff may have assignments that start after the
    // period begin, and we must not cut them off.
    const endDate =
      win.endDate > scheduleEndDate(win.startDate) ? win.endDate : scheduleEndDate(win.startDate);

    // Fetch nurses fresh from the server so newly added or reactivated staff are
    // always included even if the React Query cache hasn't been invalidated yet.
    type NurseRow = {
      id: string;
      name: string;
      role: string;
      ward: string | null;
      facility: string | null;
      is_active?: boolean;
      left_on?: string | null;
    };
    // Staff who left keep their worked days in the export, marked with their last day.
    const freshNurses = (await api.get<NurseRow[]>("/nurses?include_inactive=true")).map((n) =>
      n.is_active === false && n.left_on
        ? { ...n, name: `${n.name} (left · last day ${fmtDate(n.left_on)})` }
        : n,
    );
    // Scope by the assignment's saved ward/role so profile changes do not hide cells.
    const scopedNurses = freshNurses.filter((n) => n.facility === win.facility);
    const nurseRoles = new Map(scopedNurses.map((n) => [n.id, n.role]));
    const nurseIds = scopedNurses.map((n) => n.id);
    const fetchedAssignments = nurseIds.length
      ? await api.get<
          (AssignmentDefinition & StaffingAssignment & { nurse_role?: string | null })[]
        >(
          `/shift-assignments?nurse_ids=${nurseIds.join(",")}&from=${win.startDate}&to=${endDate}&status=published&include_shift_definition=true&include_staffing_definition=true${win.ward !== null ? `&ward=${encodeURIComponent(win.ward)}` : "&ward_null=true"}`,
        )
      : [];
    const allAssignments =
      win.ward === null && win.roleGroup
        ? fetchedAssignments.filter(
            (a) =>
              roleGroupOf(a.nurse_role ?? nurseRoles.get(a.nurse_id) ?? "", win.facility) ===
              win.roleGroup,
          )
        : fetchedAssignments;
    const definitions = scheduleExportDefinitions(allAssignments);
    const assignMap = definitions.cells;
    const staffing =
      win.ward !== null
        ? assessScheduleStaffing(allAssignments, dateRange(win.startDate, endDate))
        : null;
    // Coverage nurse printouts list nights/weekends nobody covered.
    const coverage =
      win.ward === null && win.roleGroup === "head"
        ? assessCoverageGaps(allAssignments, dateRange(win.startDate, endDate))
        : null;
    if (coverage) definitions.html += coverage.html;
    // Raw cells for on-duty totals (day/night comes from the saved shift times).
    const rawCells = new Map(
      allAssignments.map((a) => [`${a.nurse_id}|${a.shift_date.slice(0, 10)}`, a]),
    );
    const cellOf = (id: string, date: string) => rawCells.get(`${id}|${date}`);
    const activeIds = new Set(allAssignments.map((a) => a.nurse_id));
    const activeNurses = scopedNurses.filter((n) => activeIds.has(n.id));
    return { activeNurses, assignMap, definitions, staffing, coverage, cellOf };
  }

  async function handleDownloadExcel(win: RotaWindow) {
    const key = winKey(win);
    setDownloading(key + "-xlsx");
    try {
      const { activeNurses, assignMap, definitions, staffing, coverage, cellOf } =
        await fetchWindowData(win);
      const endDate = scheduleEndDate(win.startDate);
      const dates = dateRange(win.startDate, endDate);
      const facilityLabel = win.facility ? ` · ${win.facility}` : "";
      const wardLabel =
        win.ward !== null
          ? ` — ${win.ward}`
          : ` — ${win.roleGroup ? FW_LABELS[win.roleGroup] : "Facility-Wide Staff"}`;
      const title = `Nurse Rota: ${fmtDate(win.startDate)} — ${fmtDate(endDate)}${facilityLabel}${wardLabel}`;
      const headers = [
        "Nurse",
        "Role",
        "Ward",
        ...dates.map((d) => {
          const dt = new Date(d + "T00:00:00");
          return `${dt.toLocaleDateString("en-GB", { weekday: "short" })} ${dt.getDate()}/${dt.getMonth() + 1}`;
        }),
      ];
      const rowData = printRowsAoa(activeNurses, dates, cellOf, (n) => [
        n.name,
        n.role,
        n.ward ? n.ward.split("|")[0] : "",
        ...dates.map((d) => assignMap.get(`${n.id}|${d}`) ?? ""),
      ]);
      const wb = xlsWorkbook();
      xlsAddAoaSheet(wb, [[title], [], headers, ...rowData], "Rota", [
        22,
        18,
        14,
        ...dates.map(() => 9),
      ]);
      xlsAddJsonSheet(wb, definitions.rows, "Shift Definitions", [14, 30, 10, 20, 24, 16, 16]);
      if (staffing) {
        xlsAddJsonSheet(wb, staffing.rows, "Staffing Assessment", [16, 14, 18, 12, 12, 12, 70]);
      }
      if (coverage?.rows.length) xlsAddJsonSheet(wb, coverage.rows, "Coverage Gaps", [10, 80]);
      const facilitySlug = win.facility
        ? `-${win.facility.replace(/\s+/g, "-").toLowerCase()}`
        : "";
      const fileSuffix =
        win.ward === null ? "-coverage-nurses" : `-${win.ward.replace(/\s+/g, "-").toLowerCase()}`;
      await xlsDownload(
        wb,
        `rota-${win.startDate.slice(0, 10)}-to-${win.endDate.slice(0, 10)}${facilitySlug}${fileSuffix}.xlsx`,
      );
    } catch {
      toast.error("Failed to generate Excel file");
    } finally {
      setDownloading(null);
    }
  }

  function escHtml(s: string): string {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function handleDownloadPdf(win: RotaWindow) {
    const key = winKey(win);
    setDownloading(key + "-pdf");
    try {
      const { activeNurses, assignMap, definitions, staffing, cellOf } = await fetchWindowData(win);
      const endDate = scheduleEndDate(win.startDate);
      const dates = dateRange(win.startDate, endDate);
      const dateHeaders = dates
        .map((d) => {
          const dt = new Date(d + "T00:00:00");
          return `<th>${dt.toLocaleDateString("en-GB", { weekday: "short" })}<br/>${dt.getDate()}/${dt.getMonth() + 1}</th>`;
        })
        .join("");
      const bodyRows = printRowsHtml(activeNurses, dates, cellOf, (n) => {
        const cells = dates
          .map((d) => {
            const s = assignMap.get(`${n.id}|${d}`) ?? "";
            return `<td style="background:${definitions.colors.get(s) ?? "#fff"}">${escHtml(s) || "—"}</td>`;
          })
          .join("");
        return `<tr><td class="nm">${escHtml(n.name)}</td><td class="sm">${escHtml(n.role)}</td><td class="sm">${n.ward ? escHtml(n.ward.split("|")[0]) : "—"}</td>${cells}</tr>`;
      });
      const pdfFacilityLabel = win.facility ? ` · ${win.facility}` : "";
      const pdfWardLabel =
        win.ward !== null
          ? ` — ${win.ward}`
          : ` — ${win.roleGroup ? FW_LABELS[win.roleGroup] : "Facility-Wide Staff"}`;
      const html = `<!DOCTYPE html>
<html><head>
<meta charset="UTF-8">
<title>Nurse Rota ${win.startDate.slice(0, 10)} — ${endDate}${pdfFacilityLabel}${pdfWardLabel}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:Arial,sans-serif;font-size:7pt;padding:1cm}
h1{font-size:11pt;margin-bottom:4px}
p{font-size:8pt;color:#555;margin-bottom:8px}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #ccc;padding:2px 3px;text-align:center;white-space:nowrap}
th{background:#e5e7eb;font-size:6pt;font-weight:600}
td.nm{text-align:left;font-weight:500;min-width:80px}
td.sm{text-align:left;color:#444;min-width:55px}
.legend{display:flex;gap:12px;margin-top:8px;font-size:7pt}
.lb{display:inline-block;width:10px;height:10px;border:1px solid #aaa;margin-right:2px;vertical-align:middle}
@media print{@page{size:A3 landscape;margin:1cm}body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body>
<h1>Nurse Rota${pdfFacilityLabel}${pdfWardLabel}</h1>
<p>${fmtDate(win.startDate)} — ${fmtDate(endDate)} &nbsp;·&nbsp; ${activeNurses.length} staff</p>
<table>
<thead><tr><th>Nurse</th><th>Role</th><th>Ward</th>${dateHeaders}</tr></thead>
<tbody>${bodyRows}</tbody>
</table>
${definitions.html}
${staffing?.html ?? ""}
<script>window.onload=()=>{window.print()}</script>
</body></html>`;
      const pw = window.open("", "_blank");
      if (!pw) {
        toast.error("Pop-up blocked — allow pop-ups to download the PDF");
        return;
      }
      pw.document.write(html);
      pw.document.close();
    } catch {
      toast.error("Failed to generate PDF");
    } finally {
      setDownloading(null);
    }
  }

  // ── Render a single approval card ──────────────────────────────────────────
  function renderCard(win: RotaWindow) {
    const key = winKey(win);
    const isBusy = busy === key;
    const isDownloadingCard = downloading?.startsWith(key);
    const stepIndex =
      win.status === "published" ? STEPS.length : STEPS.findIndex((s) => s.status === win.status);

    const meta = windowMeta.get(key);
    const extraStaff = meta?.extraStaff ?? [];

    let canApprove = false;
    let nextStatus: AssignmentStatus = "draft";
    let approveLabel = "";
    if (win.status === "submitted" && canApproveRota) {
      canApprove = true;
      nextStatus = "cno_approved";
      approveLabel = `Approve (${rotaApprover})`;
    } else if (win.status === "cno_approved" && canPublish) {
      canApprove = true;
      nextStatus = "published";
      approveLabel = "Publish Rota";
    }

    // Reject-to-draft uses the same capability as approving forward at that
    // stage — CNO (approve_rota) can bounce a submitted OR cno_approved rota
    // back to draft, matching routes/shift-assignments.js's classification.
    const canReject =
      (win.status === "submitted" || win.status === "cno_approved") && canApproveRota;

    const showActions = canApprove || canReject || win.status === "published";

    return (
      <div key={key} className="rounded-xl border bg-card overflow-hidden flex flex-col">
        {/* Header */}
        <div className="px-4 py-3.5 border-b flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-semibold leading-snug">
              {win.ward ?? (win.roleGroup ? FW_LABELS[win.roleGroup] : "Facility-Wide Staff")}
            </p>
            {win.facility && (
              <p className="text-xs font-medium text-primary/80 mt-0.5">{win.facility}</p>
            )}
            <p className="text-xs font-medium text-foreground/70 mt-0.5">
              {fmtDate(win.startDate)} — {fmtDate(scheduleEndDate(win.startDate))}
            </p>
            <p className="text-xs text-muted-foreground mt-0.5">
              {win.nurseCount} nurses · {win.assignmentCount} assignments
            </p>
            {extraStaff.length > 0 && (
              <p className="text-xs text-orange-600 dark:text-orange-400 mt-1">
                Extra shifts:{" "}
                {extraStaff
                  .map((e) => `${e.name} +${e.extra} extra shift${e.extra > 1 ? "s" : ""}`)
                  .join(", ")}
              </p>
            )}
          </div>
          <span
            className={cn(
              "inline-flex items-center gap-1.5 text-xs font-medium px-2 py-1 rounded-full border shrink-0",
              STATUS_COLORS[win.status],
            )}
          >
            {win.status === "published" ? (
              <CheckCircle2 className="h-3 w-3" />
            ) : (
              <Clock className="h-3 w-3" />
            )}
            {statusLabel(win.status)}
          </span>
        </div>

        {/* Step tracker */}
        {meta?.staffing && (
          <details className="px-4 py-3 border-b text-xs">
            <summary className="cursor-pointer font-medium">
              {meta.staffing.shortfalls.length
                ? `Staffing shortfalls (${meta.staffing.shortfalls.length})`
                : "Staffing — saved requirements"}
            </summary>
            <div className="mt-2 max-h-64 overflow-auto">
              {meta.staffing.shortfalls.length
                ? meta.staffing.shortfalls.map((s, index) => (
                    <p key={index} className="py-1 border-b">
                      {shortfallSummary(s)}
                    </p>
                  ))
                : meta.staffing.rows.length === 1 && meta.staffing.rows[0].Status
                  ? String(meta.staffing.rows[0].Status)
                  : "Every day meets the saved staffing requirements."}
            </div>
          </details>
        )}
        <div className="px-4 py-3 overflow-x-auto">
          <ol className="flex items-center gap-0 w-max">
            {STEPS.map((step, idx) => {
              const done = idx < stepIndex;
              const active = idx === stepIndex;
              const last = idx === STEPS.length - 1;
              return (
                <li key={step.key} className="flex items-center">
                  <div className="flex flex-col items-center gap-1">
                    <div
                      className={cn(
                        "h-6 w-6 rounded-full border-2 flex items-center justify-center text-xs font-bold",
                        done
                          ? "bg-emerald-500 border-emerald-500 text-white"
                          : active
                            ? "bg-primary border-primary text-primary-foreground"
                            : "bg-muted border-border text-muted-foreground",
                      )}
                    >
                      {done ? <CheckCircle2 className="h-3.5 w-3.5" /> : <span>{idx + 1}</span>}
                    </div>
                    <span
                      className={cn(
                        "text-[9px] whitespace-nowrap",
                        active ? "font-semibold text-foreground" : "text-muted-foreground",
                      )}
                    >
                      {step.key === "cno_approved" ? approvedStep : step.label}
                    </span>
                  </div>
                  {!last && (
                    <div
                      className={cn(
                        "h-0.5 w-6 sm:w-10 mx-1 mb-4",
                        done ? "bg-emerald-500" : "bg-border",
                      )}
                    />
                  )}
                </li>
              );
            })}
          </ol>
        </div>

        {/* Actions */}
        {showActions && (
          <div className="border-t bg-muted/30 mt-auto">
            <div className="px-4 py-2.5 flex items-center justify-end gap-2 flex-wrap">
              {canReject && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => reject(win)}
                  className="h-8 px-3 rounded-md border bg-card text-xs inline-flex items-center gap-1.5 hover:bg-destructive/10 hover:border-destructive hover:text-destructive disabled:opacity-50"
                >
                  <XCircle className="h-3.5 w-3.5" /> Return
                </button>
              )}
              {canApprove && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => advance(win, nextStatus)}
                  className={cn(
                    "h-8 px-3 rounded-md text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50",
                    nextStatus === "published"
                      ? "bg-emerald-600 text-white hover:bg-emerald-700"
                      : "bg-primary text-primary-foreground hover:opacity-90",
                  )}
                >
                  {nextStatus === "published" ? (
                    <BookOpen className="h-3.5 w-3.5" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  {approveLabel}
                </button>
              )}
              {win.status === "published" && (
                <>
                  {canRevertPublished && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => revertPublished(win)}
                      className="h-8 px-3 rounded-md border bg-card text-xs inline-flex items-center gap-1.5 hover:bg-amber-50 hover:border-amber-400 hover:text-amber-700 disabled:opacity-50"
                      title="Admin only — returns schedule to Draft (data unchanged)"
                    >
                      <Undo2 className="h-3.5 w-3.5" /> Unpublish
                    </button>
                  )}
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      type="button"
                      disabled={!!isDownloadingCard}
                      onClick={() => handleDownloadExcel(win)}
                      className="h-8 px-3 rounded-md border bg-card text-xs inline-flex items-center gap-1.5 hover:bg-muted disabled:opacity-50"
                    >
                      <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" />
                      {downloading === key + "-xlsx" ? "…" : "Excel"}
                    </button>
                    <button
                      type="button"
                      disabled={!!isDownloadingCard}
                      onClick={() => handleDownloadPdf(win)}
                      className="h-8 px-3 rounded-md border bg-card text-xs inline-flex items-center gap-1.5 hover:bg-muted disabled:opacity-50"
                    >
                      <FileDown className="h-3.5 w-3.5 text-red-500" />
                      {downloading === key + "-pdf" ? "…" : "PDF"}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // ── Tab styles ─────────────────────────────────────────────────────────────

  const tabCls = (t: typeof tab) =>
    `px-4 py-2 text-sm font-medium rounded-md transition inline-flex items-center ${tab === t ? "bg-primary text-primary-foreground" : "hover:bg-muted text-muted-foreground"}`;

  // ── Page render ────────────────────────────────────────────────────────────

  return (
    <div className="space-y-5">
      <PageHeader
        title="Approval Workflow"
        subtitle={`Draft → Submitted → ${rotaApprover === "CNO" ? "CNO Approved" : "Approved"} → Published`}
      />

      {/* Tabs */}
      <div className="flex gap-1 bg-muted/50 rounded-lg p-1 w-fit flex-wrap">
        <button type="button" className={tabCls("rota")} onClick={() => setTab("rota")}>
          Rota Approvals
        </button>
        {canGrantRotaEditAccess && (
          <button
            type="button"
            className={tabCls("edit-access")}
            onClick={() => setTab("edit-access")}
          >
            Edit Access Requests
            {pendingEditRequestCount > 0 && (
              <span className="ml-1.5 inline-flex items-center justify-center h-4 min-w-4 px-1 rounded-full bg-amber-500 text-white text-[10px] font-bold">
                {pendingEditRequestCount}
              </span>
            )}
          </button>
        )}
      </div>

      {tab === "rota" && (
        <>
          {/* Workflow stage banners */}
          {workflowStatus?.firstRotaPublished && (
            <div className="space-y-2">
              {/* HR action needed */}
              {(canApproveRota || isAdmin) && workflowStatus.nextRotaStage === "submitted" && (
                <div className="flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-950/20 dark:text-amber-300 dark:border-amber-700">
                  <Clock className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    <p className="font-medium">Draft rota awaiting {rotaApprover} approval</p>
                    <p className="mt-0.5 opacity-80">
                      The draft for the period starting {fmtWD(workflowStatus.nextPeriodStart)} has
                      been submitted. Review and approve it below.
                    </p>
                  </div>
                </div>
              )}

              {/* Publish reminder */}
              {(canPublishRota || isAdmin) && workflowStatus.nextRotaStage === "cno_approved" && (
                <div className="flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-950/20 dark:text-amber-300 dark:border-amber-700">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    <p className="font-medium">Rota approved — ready to publish</p>
                    <p className="mt-0.5 opacity-80">
                      {rotaApprover} has approved the rota for{" "}
                      {fmtWD(workflowStatus.nextPeriodStart)}. Publish it so nurses can view their
                      schedule (or it auto-publishes at the T-14 deadline).
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}

          {isLoading ? (
            <p className="py-16 text-center text-sm text-muted-foreground">Loading…</p>
          ) : windows.length === 0 ? (
            <EmptyState
              icon={<FileCheck2 className="h-6 w-6" />}
              title="No rotas found"
              description="Generate a rota from the Rota page — it will appear here once created."
            />
          ) : (
            <>
              {/* Facility chip strip */}
              <FacilityChips
                value={effectiveFacility}
                onChange={setSelectedFacility}
                locked={!!lockedFacility}
                showAll={false}
              />

              {/* Periods for the selected facility */}
              {windowsByPeriod.length === 0 ? (
                <p className="py-12 text-center text-sm text-muted-foreground">
                  No active schedules for {effectiveFacility}. Published rotas older than 14 days
                  are in{" "}
                  <span className="font-medium text-foreground">Reports → Schedule Archive</span>.
                  Generate a new rota from the{" "}
                  <span className="font-medium text-foreground">Rota</span> page.
                </p>
              ) : (
                <div className="space-y-8">
                  {(showAllPeriods ? windowsByPeriod : windowsByPeriod.slice(0, 1)).map(
                    ([periodStart, periodWins]) => {
                      const periodEnd = scheduleEndDate(periodStart);
                      const coverageWins = periodWins.filter((w) => w.ward === null);
                      const wardWins = periodWins.filter((w) => w.ward !== null);
                      return (
                        <div key={periodStart}>
                          {/* Period header */}
                          <div className="flex items-center gap-2 mb-4">
                            <CalendarRange className="h-4 w-4 text-muted-foreground shrink-0" />
                            <h2 className="text-sm font-semibold text-foreground">
                              {fmtDate(periodStart)} — {fmtDate(periodEnd)}
                            </h2>
                            <span className="text-xs text-muted-foreground">
                              · {periodWins.length} schedule{periodWins.length !== 1 ? "s" : ""}
                            </span>
                            <div className="flex-1 h-px bg-border ml-1" />
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                            {[...coverageWins, ...wardWins].map((win) => renderCard(win))}
                          </div>
                        </div>
                      );
                    },
                  )}

                  {windowsByPeriod.length > 1 && (
                    <div className="flex justify-center pt-2">
                      <button
                        type="button"
                        onClick={() => setShowAllPeriods((v) => !v)}
                        className="text-xs text-muted-foreground hover:text-foreground underline"
                      >
                        {showAllPeriods
                          ? "Show fewer periods"
                          : `Show ${windowsByPeriod.length - 1} older period${windowsByPeriod.length - 1 !== 1 ? "s" : ""}`}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}

      {tab === "edit-access" && canGrantRotaEditAccess && (
        <div className="bg-card border rounded-xl overflow-hidden">
          {allEditRequests.length === 0 ? (
            <EmptyState
              icon={<ClipboardList className="h-6 w-6" />}
              title="No edit-access requests yet"
              description="When a head nurse requests permission to edit an auto-generated draft, it will appear here — pending, approved and declined requests are all kept so you can always see who requested what and how it was decided."
            />
          ) : (
            <>
              <div className="px-4 py-3 border-b bg-muted/30 space-y-3">
                <div>
                  <p className="text-sm font-semibold">
                    Rota edit-access requests ({filteredEditRequests.length}
                    {filteredEditRequests.length !== allEditRequests.length &&
                      ` of ${allEditRequests.length}`}
                    )
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Full history of head-nurse requests to edit an auto-generated draft. Declining a
                    Pending request auto-submits their draft as-is.
                  </p>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <FacilityChips
                    value={editReqFacilityFilter}
                    onChange={(f) => {
                      setEditReqFacilityFilter(f);
                      setEditReqPage(1);
                    }}
                    showAll
                    className="mr-2"
                  />
                  <select
                    aria-label="Filter by status"
                    value={editReqStatusFilter}
                    onChange={(e) => {
                      setEditReqStatusFilter(e.target.value as typeof editReqStatusFilter);
                      setEditReqPage(1);
                    }}
                    className="h-9 px-3 rounded-md border bg-card text-sm"
                  >
                    <option value="all">All statuses</option>
                    <option value="Pending">Pending</option>
                    <option value="Approved">Approved</option>
                    <option value="Declined">Declined</option>
                    <option value="Expired">Expired</option>
                  </select>
                  <select
                    aria-label="Filter by rota period"
                    value={editReqPeriodFilter}
                    onChange={(e) => {
                      setEditReqPeriodFilter(e.target.value);
                      setEditReqPage(1);
                    }}
                    className="h-9 px-3 rounded-md border bg-card text-sm"
                  >
                    <option value="">All periods</option>
                    {editReqPeriods.map((p) => (
                      <option key={p} value={p}>
                        Period {fmtDate(p)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {filteredEditRequests.length === 0 ? (
                <EmptyState
                  icon={<ClipboardList className="h-6 w-6" />}
                  title="No requests match these filters"
                  description="Try a different status, facility, or rota period."
                />
              ) : (
                <div className="divide-y">
                  {editReqPageItems.map((req) => (
                    <div
                      key={req.id}
                      className="px-4 py-3 flex items-start justify-between gap-3 flex-wrap"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="text-sm font-medium">
                            {req.requested_by_name ?? "Head nurse"} · {req.facility} ·{" "}
                            {req.ward ?? FW_LABELS[(req.role_group as FacilityWideGroup) ?? "head"]}
                          </p>
                          <span
                            className={cn(
                              "text-[10px] font-medium px-1.5 py-0.5 rounded-full border shrink-0",
                              EDIT_REQ_STATUS_COLORS[req.status],
                            )}
                          >
                            {req.status}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          Period {fmtDate(req.period_start)} → {fmtDate(req.period_end)} · Requested{" "}
                          {fmtDate(req.created_at)}
                          {req.reviewed_at && (
                            <>
                              {" "}
                              · {req.status === "Expired" ? "Expired" : "Decided"}{" "}
                              {fmtDate(req.reviewed_at)}
                            </>
                          )}
                        </p>
                        <p className="text-xs mt-1">{req.reason}</p>
                        {req.review_note && (
                          <p className="text-xs text-muted-foreground mt-1">
                            {req.status === "Expired" ? "" : `${editAccessApprover} note: `}
                            {req.review_note}
                          </p>
                        )}
                      </div>
                      {req.status === "Pending" && (
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={decidingEditRequest === req.id}
                            onClick={() => {
                              setDeclineEditReason("");
                              setDecliningEditReq(req);
                            }}
                            className="h-8 px-3 rounded-md border bg-card text-xs hover:bg-muted disabled:opacity-50"
                          >
                            Decline
                          </button>
                          <button
                            type="button"
                            disabled={decidingEditRequest === req.id}
                            onClick={() => decideEditRequest(req, "Approved")}
                            className="h-8 px-3 rounded-md bg-primary text-primary-foreground text-xs font-medium disabled:opacity-50"
                          >
                            Grant Access
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {filteredEditRequests.length > 0 && (
                <Pagination
                  page={editReqPage}
                  totalPages={editReqTotalPages}
                  pageSize={editReqPageSize}
                  totalItems={filteredEditRequests.length}
                  onPage={setEditReqPage}
                  onPageSize={(s) => {
                    setEditReqPageSize(s);
                    setEditReqPage(1);
                  }}
                />
              )}
            </>
          )}
        </div>
      )}
      {decliningEditReq && (
        <Modal title="Decline Edit-Access Request" onClose={() => setDecliningEditReq(null)}>
          <form
            className="space-y-4"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!declineEditReason.trim()) {
                toast.error("Please provide a reason for declining.");
                return;
              }
              await decideEditRequest(decliningEditReq, "Declined", declineEditReason.trim());
              setDecliningEditReq(null);
            }}
          >
            <div className="rounded-md bg-muted/40 p-3 text-sm">
              <p className="font-medium">
                {decliningEditReq.requested_by_name ?? "Head nurse"} · {decliningEditReq.facility} ·{" "}
                {decliningEditReq.ward ??
                  FW_LABELS[(decliningEditReq.role_group as FacilityWideGroup) ?? "head"]}
              </p>
              <p className="text-xs text-muted-foreground mt-1">{decliningEditReq.reason}</p>
            </div>
            <div>
              <label htmlFor="decline-edit-reason" className="text-sm font-medium">
                Reason for declining
              </label>
              <textarea
                id="decline-edit-reason"
                required
                rows={3}
                value={declineEditReason}
                onChange={(e) => setDeclineEditReason(e.target.value)}
                placeholder="e.g. the draft is already correct — no changes are needed before submitting"
                className="w-full mt-1.5 px-3 py-2 rounded-md border bg-card text-sm outline-none focus:ring-2 focus:ring-ring resize-none"
              />
              <p className="text-xs text-muted-foreground mt-1">
                The draft will be auto-submitted for review as-is once declined. This note is sent
                to {decliningEditReq.requested_by_name ?? "the requester"} so they know why.
              </p>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDecliningEditReq(null)}
                className="h-9 px-4 rounded-md border bg-card text-sm hover:bg-muted"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={decidingEditRequest === decliningEditReq.id}
                className="h-9 px-4 rounded-md bg-destructive text-destructive-foreground text-sm font-medium disabled:opacity-50"
              >
                Decline Request
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
