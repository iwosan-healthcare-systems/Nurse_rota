import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CheckCircle2, Clock, Download, Timer, XCircle } from "lucide-react";
import { api } from "@/lib/api";
import { logAudit } from "@/lib/audit";
import { useAuth } from "@/lib/auth-context";
import { cn } from "@/lib/utils";
import { fmtMinutes, useShiftEndSettings } from "@/lib/shift-end";
import { xlsAddJsonSheet, xlsDownload, xlsWorkbook } from "@/lib/excel-export";
import { DateRangeFilter, type DateRangeFilterValue } from "@/components/DateRangeFilter";
import { Pagination, usePagination } from "@/components/Pagination";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// A late clock-out, overtime or a shift nobody clocked out of (GET /shift-logs/clock-outs).
type ClockOutRow = {
  id: string;
  nurse_id: string;
  shift_date: string;
  shift_type: string;
  shift_name: string | null;
  started_at: string;
  expected_end_at: string;
  ended_at: string | null;
  actual_ended_at: string | null;
  hours_logged: number | string | null;
  end_method: "nurse" | "manager" | "auto" | "not_clocked_out" | null;
  late_clock_out_reason: string | null;
  overtime_minutes: number | null;
  overtime_status: "pending" | "approved" | "rejected" | null;
  overtime_approved_minutes: number | null;
  overtime_reviewed_at: string | null;
  overtime_review_note: string | null;
  overtime_reviewed_by_name: string | null;
  nurse_name: string;
  facility: string | null;
  ward: string | null;
  role: string;
};

type StatusFilter = "all" | "pending" | "approved" | "rejected" | "not_clocked_out";
const STATUS_FILTERS: { key: StatusFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "pending", label: "Awaiting review" },
  { key: "approved", label: "Approved" },
  { key: "rejected", label: "Rejected" },
  { key: "not_clocked_out", label: "Not clocked out" },
];

const fmtDay = (ymd: string) =>
  new Date(`${ymd.slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
const fmtClock = (instant: string) =>
  new Date(instant).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
// Clock time, with the date when it falls on another day than the shift date.
function fmtWhen(instant: string, shiftDate: string) {
  const d = new Date(instant);
  return d.toLocaleDateString("en-CA") === shiftDate.slice(0, 10)
    ? fmtClock(instant)
    : `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${fmtClock(instant)}`;
}
const shiftName = (r: ClockOutRow) =>
  r.shift_name ??
  (r.shift_type === "M" ? "Morning" : r.shift_type === "N" ? "Night" : r.shift_type);
const statusOf = (r: ClockOutRow): Exclude<StatusFilter, "all"> | "late" =>
  r.end_method === "not_clocked_out" ? "not_clocked_out" : (r.overtime_status ?? "late");

function StatusBadge({ row }: { row: ClockOutRow }) {
  const status = statusOf(row);
  const styles: Record<typeof status, string> = {
    pending: "bg-amber-50 text-amber-800 border-amber-200",
    approved: "bg-emerald-50 text-emerald-700 border-emerald-200",
    rejected: "bg-red-50 text-red-700 border-red-200",
    not_clocked_out: "bg-muted text-muted-foreground",
    late: "bg-sky-50 text-sky-700 border-sky-200",
  };
  const labels: Record<typeof status, string> = {
    pending: "Awaiting review",
    approved: `Approved · ${fmtMinutes(row.overtime_approved_minutes ?? row.overtime_minutes ?? 0)}`,
    rejected: "Rejected",
    not_clocked_out: "Not clocked out",
    late: "Late clock-out",
  };
  return (
    <span
      className={cn(
        "inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-semibold",
        styles[status],
      )}
    >
      {labels[status]}
    </span>
  );
}

/** Reports → Clock-outs & Overtime. */
export function ClockOutReport({ facility }: { facility: string | null }) {
  const qc = useQueryClient();
  const { canApproveOvertime } = useAuth();
  const { settings: shiftEnd } = useShiftEndSettings();
  const [range, setRange] = useState<DateRangeFilterValue>({ from: "", to: "" });
  const [status, setStatus] = useState<StatusFilter>("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [review, setReview] = useState<{
    row: ClockOutRow;
    decision: "approved" | "rejected";
    minutes: string;
    note: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);

  const { data: rows = [], isLoading } = useQuery<ClockOutRow[]>({
    queryKey: ["clock-out-report", range.from, range.to],
    queryFn: () => {
      const q = new URLSearchParams();
      if (range.from) q.set("from", range.from);
      if (range.to) q.set("to", range.to);
      return api.get<ClockOutRow[]>(`/shift-logs/clock-outs?${q}`);
    },
  });

  const scoped = useMemo(
    () => (facility ? rows.filter((r) => r.facility === facility) : rows),
    [rows, facility],
  );
  const filtered = useMemo(
    () => (status === "all" ? scoped : scoped.filter((r) => statusOf(r) === status)),
    [scoped, status],
  );
  const { pageItems, totalPages, safePage } = usePagination(filtered, pageSize, page);
  const totals = useMemo(() => {
    const sum = (list: ClockOutRow[], pick: (r: ClockOutRow) => number) =>
      list.reduce((s, r) => s + pick(r), 0);
    const pending = scoped.filter((r) => r.overtime_status === "pending");
    const approved = scoped.filter((r) => r.overtime_status === "approved");
    return {
      pendingCount: pending.length,
      pendingMinutes: sum(pending, (r) => r.overtime_minutes ?? 0),
      approvedMinutes: sum(approved, (r) => r.overtime_approved_minutes ?? r.overtime_minutes ?? 0),
      notClockedOut: scoped.filter((r) => r.end_method === "not_clocked_out").length,
    };
  }, [scoped]);

  async function saveReview() {
    if (!review) return;
    const minutes = Number(review.minutes);
    const max = review.row.overtime_minutes ?? 0;
    if (
      review.decision === "approved" &&
      (!Number.isInteger(minutes) || minutes < 1 || minutes > max)
    )
      return toast.error(`Approve between 1 and ${max} minutes`);
    if (review.decision === "rejected" && !review.note.trim())
      return toast.error("Give a reason for rejecting the overtime");
    setSaving(true);
    try {
      await api.patch(`/shift-logs/${review.row.id}/overtime`, {
        decision: review.decision,
        approved_minutes: review.decision === "approved" ? minutes : undefined,
        note: review.note.trim() || undefined,
      });
      void logAudit(
        review.decision === "approved" ? "Approved overtime" : "Rejected overtime",
        `${review.row.nurse_name} — ${shiftName(review.row)} shift on ${fmtDay(review.row.shift_date)}${
          review.decision === "approved" ? ` (${fmtMinutes(minutes)})` : ""
        }`,
      );
      toast.success(review.decision === "approved" ? "Overtime approved" : "Overtime rejected");
      setReview(null);
      await qc.invalidateQueries({ queryKey: ["clock-out-report"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save the review");
    } finally {
      setSaving(false);
    }
  }

  async function exportExcel() {
    try {
      const wb = xlsWorkbook();
      xlsAddJsonSheet(
        wb,
        filtered.map((r) => ({
          Date: fmtDay(r.shift_date),
          Staff: r.nurse_name,
          Role: r.role,
          Facility: r.facility ?? "",
          Ward: r.ward?.split("|")[0] ?? "",
          Shift: shiftName(r),
          "Scheduled end": fmtWhen(r.expected_end_at, r.shift_date),
          "Clocked out": r.actual_ended_at ? fmtWhen(r.actual_ended_at, r.shift_date) : "",
          "Hours credited": Number(r.hours_logged ?? 0),
          "Overtime (min)": r.overtime_minutes ?? 0,
          "Approved (min)":
            r.overtime_status === "approved" ? (r.overtime_approved_minutes ?? 0) : 0,
          Status:
            statusOf(r) === "not_clocked_out"
              ? "Not clocked out"
              : statusOf(r) === "pending"
                ? "Awaiting review"
                : statusOf(r) === "late"
                  ? "Late clock-out"
                  : statusOf(r) === "approved"
                    ? "Approved"
                    : "Rejected",
          "Late clock-out reason": r.late_clock_out_reason ?? "",
          "Reviewed by": r.overtime_reviewed_by_name ?? "",
          "Review note": r.overtime_review_note ?? "",
        })),
        "Clock-outs & Overtime",
        [16, 24, 18, 18, 16, 12, 14, 14, 12, 12, 12, 16, 40, 20, 30],
      );
      await xlsDownload(wb, `clock-outs-overtime-${new Date().toLocaleDateString("en-CA")}.xlsx`);
      toast.success("Exported");
    } catch {
      toast.error("Export failed");
    }
  }

  return (
    <div className="space-y-4">
      {shiftEnd.mode === "auto" && (
        <p className="rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          Shifts currently end automatically at the scheduled time, so new late clock-outs and
          overtime are not recorded. An administrator can switch to manual clock-out in System
          Settings → Shift End. Earlier records still show here.
        </p>
      )}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          { icon: Clock, label: "Awaiting review", value: String(totals.pendingCount) },
          {
            icon: Timer,
            label: "Overtime awaiting review",
            value: fmtMinutes(totals.pendingMinutes),
          },
          {
            icon: CheckCircle2,
            label: "Overtime approved",
            value: fmtMinutes(totals.approvedMinutes),
          },
          { icon: XCircle, label: "Not clocked out", value: String(totals.notClockedOut) },
        ].map((s) => (
          <div key={s.label} className="rounded-xl border bg-card p-4">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <s.icon className="h-3.5 w-3.5" /> {s.label}
            </div>
            <p className="mt-1 text-xl font-semibold tabular-nums">{s.value}</p>
          </div>
        ))}
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <DateRangeFilter
          value={range}
          onChange={(v) => {
            setRange(v);
            setPage(1);
          }}
        />
        {filtered.length > 0 && (
          <button
            type="button"
            onClick={() => void exportExcel()}
            className="inline-flex items-center gap-2 h-9 px-3 rounded-md border bg-card text-sm hover:bg-muted ml-auto"
          >
            <Download className="h-4 w-4" /> Export Excel
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {STATUS_FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={() => {
              setStatus(f.key);
              setPage(1);
            }}
            className={cn(
              "rounded-full border px-3 py-1 text-xs font-medium transition",
              status === f.key
                ? "bg-primary text-primary-foreground border-primary"
                : "bg-card hover:bg-muted",
            )}
          >
            {f.label}
          </button>
        ))}
      </div>

      {isLoading ? (
        <p className="py-16 text-center text-sm text-muted-foreground">Loading…</p>
      ) : filtered.length === 0 ? (
        <p className="py-16 text-center text-sm text-muted-foreground">
          {scoped.length === 0
            ? "No late clock-outs, overtime or unclosed shifts recorded."
            : "Nothing matches the selected filter."}
        </p>
      ) : (
        <div className="bg-card border rounded-xl shadow-soft overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/40 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3 text-left">Date</th>
                  <th className="px-4 py-3 text-left">Staff</th>
                  <th className="px-4 py-3 text-left">Shift</th>
                  <th className="px-4 py-3 text-left">Scheduled end</th>
                  <th className="px-4 py-3 text-left">Clocked out</th>
                  <th className="px-4 py-3 text-left">Overtime</th>
                  <th className="px-4 py-3 text-left min-w-56">Reason</th>
                  <th className="px-4 py-3 text-left">Status</th>
                  {canApproveOvertime && (
                    <th className="px-4 py-3">
                      <span className="sr-only">Review</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {pageItems.map((r) => (
                  <tr key={r.id} className="align-top hover:bg-muted/30">
                    <td className="px-4 py-3 font-medium whitespace-nowrap">
                      {fmtDay(r.shift_date)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-medium">{r.nurse_name}</div>
                      <div className="text-xs text-muted-foreground">
                        {[r.role, r.ward?.split("|")[0], facility ? null : r.facility]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">{shiftName(r)}</td>
                    <td className="px-4 py-3 whitespace-nowrap tabular-nums">
                      {fmtWhen(r.expected_end_at, r.shift_date)}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap tabular-nums">
                      {r.actual_ended_at ? (
                        <>
                          {fmtWhen(r.actual_ended_at, r.shift_date)}
                          {r.end_method === "manager" && (
                            <div className="text-[11px] text-muted-foreground">by a manager</div>
                          )}
                        </>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap tabular-nums">
                      {r.overtime_minutes ? fmtMinutes(r.overtime_minutes) : "—"}
                    </td>
                    <td className="px-4 py-3 text-xs">
                      {r.end_method === "not_clocked_out" ? (
                        <span className="text-muted-foreground">
                          Closed by the system; hours credited to the scheduled end.
                        </span>
                      ) : (
                        (r.late_clock_out_reason ?? "—")
                      )}
                      {r.overtime_reviewed_at && (
                        <p className="mt-1 text-[11px] text-muted-foreground">
                          Reviewed by {r.overtime_reviewed_by_name ?? "a manager"},{" "}
                          {new Date(r.overtime_reviewed_at).toLocaleDateString("en-GB", {
                            day: "numeric",
                            month: "short",
                          })}
                          {r.overtime_review_note ? `: ${r.overtime_review_note}` : ""}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge row={r} />
                    </td>
                    {canApproveOvertime && (
                      <td className="px-4 py-3 whitespace-nowrap text-right">
                        {r.overtime_minutes ? (
                          <div className="inline-flex gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                setReview({
                                  row: r,
                                  decision: "approved",
                                  minutes: String(
                                    r.overtime_approved_minutes ?? r.overtime_minutes,
                                  ),
                                  note: "",
                                })
                              }
                              className="h-8 px-2.5 rounded-md border border-emerald-300 text-emerald-700 text-xs font-medium hover:bg-emerald-50"
                            >
                              {r.overtime_status === "pending" ? "Approve" : "Change"}
                            </button>
                            {r.overtime_status !== "rejected" && (
                              <button
                                type="button"
                                onClick={() =>
                                  setReview({ row: r, decision: "rejected", minutes: "", note: "" })
                                }
                                className="h-8 px-2.5 rounded-md border border-red-300 text-red-700 text-xs font-medium hover:bg-red-50"
                              >
                                Reject
                              </button>
                            )}
                          </div>
                        ) : null}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination
            page={safePage}
            totalPages={totalPages}
            pageSize={pageSize}
            totalItems={filtered.length}
            onPage={setPage}
            onPageSize={(s) => {
              setPageSize(s);
              setPage(1);
            }}
          />
        </div>
      )}

      <Dialog open={!!review} onOpenChange={(open) => !open && !saving && setReview(null)}>
        <DialogContent>
          {review && (
            <>
              <DialogHeader>
                <DialogTitle>
                  {review.decision === "approved" ? "Approve overtime" : "Reject overtime"}
                </DialogTitle>
              </DialogHeader>
              <div className="space-y-3 text-sm">
                <p className="text-muted-foreground">
                  {review.row.nurse_name} · {shiftName(review.row)} shift on{" "}
                  {fmtDay(review.row.shift_date)} · clocked out{" "}
                  {fmtMinutes(review.row.overtime_minutes ?? 0)} after the scheduled end.
                </p>
                {review.row.late_clock_out_reason && (
                  <p className="rounded-md bg-muted/50 px-3 py-2 text-xs">
                    “{review.row.late_clock_out_reason}”
                  </p>
                )}
                {review.decision === "approved" && (
                  <label className="flex items-center gap-2">
                    <span>Minutes to approve</span>
                    <input
                      type="number"
                      min={1}
                      max={review.row.overtime_minutes ?? 1}
                      value={review.minutes}
                      onChange={(e) => setReview({ ...review, minutes: e.target.value })}
                      className="h-9 w-24 rounded-md border bg-background px-3 text-right"
                    />
                    <span className="text-xs text-muted-foreground">
                      of {review.row.overtime_minutes}
                    </span>
                  </label>
                )}
                <label className="block">
                  <span>
                    Note{" "}
                    {review.decision === "approved" ? (
                      <span className="text-xs text-muted-foreground">(optional)</span>
                    ) : (
                      <span className="text-xs text-muted-foreground">(required)</span>
                    )}
                  </span>
                  <textarea
                    value={review.note}
                    onChange={(e) => setReview({ ...review, note: e.target.value })}
                    maxLength={500}
                    rows={2}
                    className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm resize-none"
                  />
                </label>
              </div>
              <DialogFooter>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setReview(null)}
                  className="h-9 px-4 rounded-md border text-sm hover:bg-muted disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void saveReview()}
                  className={cn(
                    "h-9 px-4 rounded-md text-sm font-medium text-white disabled:opacity-50",
                    review.decision === "approved"
                      ? "bg-emerald-600 hover:bg-emerald-700"
                      : "bg-red-600 hover:bg-red-700",
                  )}
                >
                  {saving ? "Saving…" : review.decision === "approved" ? "Approve" : "Reject"}
                </button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
