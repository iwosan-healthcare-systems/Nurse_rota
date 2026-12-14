import { createFileRoute, Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/PageHeader";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useMemo, useState } from "react";
import { Building2, ClipboardList, Plus, Trash2, Loader2, Pencil } from "lucide-react";
import { useAuth } from "@/lib/auth-context";
import { EmptyState } from "@/components/EmptyState";
import { Modal } from "./staff";
import { toast } from "sonner";
import { logAudit } from "@/lib/audit";
import type { WardQuestions } from "@/lib/locum-questions";
import { LocumQuestionsModal } from "@/components/wards/LocumQuestionsModal";

export const Route = createFileRoute("/_app/wards")({
  head: () => ({
    meta: [
      { title: "Wards — Nurses Rota" },
      {
        name: "description",
        content: "Manage hospital wards and minimum staffing requirements per shift.",
      },
    ],
  }),
  component: WardsPage,
});

const WARD_QUERY_KEYS = [
  ["wards"],
  ["gen-wards"],
  ["wards-by-facility"],
  ["wards-simple"],
] as const;

type Ward = {
  id: string;
  name: string;
  facility: string | null;
  /** From the site's scheduling rules; null when the site has no saved rules yet. */
  staffing: StaffingLine[] | null;
} & WardQuestions;
// A ward's minimum staff on duty for one shift, across the week (GET /wards).
type StaffingLine = {
  code: string;
  name: string;
  nurse: { min: number; max: number };
  na: { min: number; max: number };
};

type StaffFacilityRow = {
  facility: string | null;
};

type FacilitySettings = {
  facilities?: Record<string, unknown>;
};

function refreshWardQueries(qc: ReturnType<typeof useQueryClient>) {
  return Promise.all(WARD_QUERY_KEYS.map((queryKey) => qc.invalidateQueries({ queryKey })));
}

function WardsPage() {
  const { canManageWards, nurseFacility, isAdmin, activeRole } = useAuth();
  const qc = useQueryClient();
  const [showAdd, setShowAdd] = useState(false);
  const [editingWard, setEditingWard] = useState<Ward | null>(null);
  const [questionsWard, setQuestionsWard] = useState<Ward | null>(null);

  const isMultiFacility = isAdmin || activeRole === "cno" || activeRole === "hr_admin";
  const defaultFacility = nurseFacility && !isMultiFacility ? nurseFacility : "";
  const [selectedFacility, setSelectedFacility] = useState(defaultFacility);

  const { data: wards = [], isLoading } = useQuery({
    queryKey: ["wards"],
    queryFn: () => api.get<Ward[]>("/wards"),
  });

  const { data: staffFacilities = [] } = useQuery({
    queryKey: ["ward-facility-staff"],
    queryFn: () => api.get<StaffFacilityRow[]>("/nurses"),
  });

  const { data: settingsFacilities = [] } = useQuery({
    queryKey: ["ward-facility-settings"],
    // This hospital's own sites; there is no built-in list to fall back to.
    queryFn: async () => {
      try {
        const { value } = await api.get<{ value?: FacilitySettings }>(
          "/portal-settings/gps_settings",
        );
        return Object.keys(value?.facilities ?? {});
      } catch {
        return [];
      }
    },
    refetchOnMount: "always",
    staleTime: 0,
  });

  const facilityOptions = useMemo(() => {
    const names = new Set<string>();
    for (const facility of settingsFacilities) {
      if (facility.trim()) names.add(facility.trim());
    }
    for (const ward of wards) if (ward.facility?.trim()) names.add(ward.facility.trim());
    for (const staff of staffFacilities) {
      if (staff.facility?.trim()) names.add(staff.facility.trim());
    }
    if (selectedFacility.trim()) names.add(selectedFacility.trim());
    if (defaultFacility.trim()) names.add(defaultFacility.trim());
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [defaultFacility, selectedFacility, settingsFacilities, staffFacilities, wards]);

  const filterOptions = isMultiFacility
    ? facilityOptions
    : selectedFacility
      ? [selectedFacility]
      : [];

  const visibleWards = selectedFacility
    ? wards.filter((w) => w.facility === selectedFacility)
    : wards;

  async function del(w: Ward) {
    if (!confirm(`Remove ward "${w.name}"?`)) return;
    try {
      await api.del(`/wards/${w.id}`);
      toast.success("Ward removed");
      logAudit("Removed ward", w.name);
      await refreshWardQueries(qc);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to remove ward");
    }
  }

  return (
    <div>
      <PageHeader
        title="Wards"
        subtitle={
          isAdmin
            ? "The wards at each site. Minimum staffing for each ward is set on the Scheduling page (Ward requirements), which the rota engine uses."
            : "The wards at each site and their minimum staff on duty."
        }
        actions={
          canManageWards &&
          selectedFacility && (
            <button
              type="button"
              onClick={() => setShowAdd(true)}
              className="inline-flex items-center gap-2 h-10 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90"
            >
              <Plus className="h-4 w-4" /> Add ward
            </button>
          )
        }
      />

      {filterOptions.length > 0 && (
        <div className="flex items-center gap-2 mb-5 flex-wrap">
          <Building2 className="h-4 w-4 text-muted-foreground shrink-0" />
          {isMultiFacility && (
            <button
              type="button"
              onClick={() => setSelectedFacility("")}
              className={`px-4 py-1.5 rounded-full text-sm font-medium border transition ${
                selectedFacility === ""
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card hover:bg-muted"
              }`}
            >
              All Facilities
            </button>
          )}
          {filterOptions.map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setSelectedFacility(f)}
              className={`px-4 py-1.5 rounded-full text-sm font-medium border transition ${
                selectedFacility === f
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card hover:bg-muted"
              }`}
            >
              {f}
            </button>
          ))}
        </div>
      )}

      {isLoading ? (
        <p className="text-sm text-muted-foreground py-12 text-center">Loading…</p>
      ) : visibleWards.length === 0 ? (
        <EmptyState
          icon={<Building2 className="h-6 w-6" />}
          title="No wards configured"
          description={
            canManageWards
              ? selectedFacility
                ? "Add the wards at this facility or branch, then set their staffing on the Scheduling page."
                : "Select a facility before adding wards."
              : "Ask an administrator to configure wards."
          }
          action={
            canManageWards &&
            selectedFacility && (
              <button
                type="button"
                onClick={() => setShowAdd(true)}
                className="inline-flex items-center gap-2 h-9 px-3 rounded-md bg-primary text-primary-foreground text-sm"
              >
                <Plus className="h-4 w-4" /> Add ward
              </button>
            )
          }
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {visibleWards.map((w) => (
            <WardCard
              key={w.id}
              ward={w}
              showFacility={!selectedFacility}
              canManage={canManageWards}
              showSchedulingLink={isAdmin}
              onEdit={() => setEditingWard(w)}
              onQuestions={() => setQuestionsWard(w)}
              onDelete={() => del(w)}
            />
          ))}
        </div>
      )}

      {showAdd && <AddWardModal facility={selectedFacility} onClose={() => setShowAdd(false)} />}
      {questionsWard && (
        <LocumQuestionsModal
          ward={questionsWard}
          wards={wards}
          onClose={() => setQuestionsWard(null)}
          onSaved={() => refreshWardQueries(qc)}
        />
      )}
      {editingWard && (
        <EditWardModal
          ward={editingWard}
          facilityOptions={facilityOptions}
          onClose={() => setEditingWard(null)}
        />
      )}
    </div>
  );
}

// "2" when every day needs the same number, "1–3" when it varies by weekday.
const staffCount = ({ min, max }: { min: number; max: number }) =>
  min === max ? String(min) : `${min}–${max}`;

function WardCard({
  ward: w,
  showFacility,
  canManage,
  showSchedulingLink,
  onEdit,
  onQuestions,
  onDelete,
}: {
  ward: Ward;
  showFacility: boolean;
  canManage: boolean;
  showSchedulingLink: boolean;
  onEdit: () => void;
  onQuestions: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="bg-card border rounded-xl p-5 shadow-soft">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-semibold truncate">{w.name}</h3>
          {showFacility && (
            <p className="mt-1 inline-flex max-w-full items-center gap-1.5 rounded-md bg-muted px-2 py-1 text-xs font-medium text-muted-foreground">
              <Building2 className="h-3 w-3 shrink-0" />
              <span className="truncate">{w.facility || "No facility assigned"}</span>
            </p>
          )}
        </div>
        {canManage && (
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              aria-label={`Edit ${w.name}`}
              onClick={onEdit}
              className="h-8 w-8 grid place-items-center rounded-md hover:bg-accent text-muted-foreground hover:text-foreground"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={`Remove ${w.name}`}
              onClick={onDelete}
              className="h-8 w-8 grid place-items-center rounded-md hover:bg-destructive/10 text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
      {/* View only: staffing is set in the site's scheduling rules, which the rota engine uses. */}
      <div className="mt-4 space-y-1.5">
        <p className="text-[10px] uppercase tracking-wide text-muted-foreground font-medium">
          Minimum staff on duty
        </p>
        {w.staffing === null ? (
          <p className="text-xs text-muted-foreground">
            This site has no saved scheduling rules yet.
          </p>
        ) : w.staffing.length === 0 ? (
          <p className="text-xs text-muted-foreground">No requirements set for this ward yet.</p>
        ) : (
          <ul className="space-y-1">
            {w.staffing.map((s) => (
              <li
                key={s.code}
                className="flex items-baseline justify-between gap-2 border rounded-md px-2.5 py-1.5"
              >
                <span className="text-xs font-medium truncate">
                  {s.name} <span className="text-muted-foreground">({s.code})</span>
                </span>
                <span className="text-xs font-semibold tabular-nums whitespace-nowrap">
                  {staffCount(s.nurse)}N{s.na.max > 0 && ` · ${staffCount(s.na)}NA`}
                </span>
              </li>
            ))}
          </ul>
        )}
        {w.staffing?.some((s) => s.nurse.min !== s.nurse.max || s.na.min !== s.na.max) && (
          <p className="text-[11px] text-muted-foreground">
            A range means the minimum differs by day of the week.
          </p>
        )}
        {/* Admins only: where the requirements are changed. Others just see them. */}
        {showSchedulingLink && (
          <p className="text-[11px] text-muted-foreground">
            Set on{" "}
            <Link to="/scheduling" className="font-medium text-primary hover:underline">
              Scheduling → Ward requirements
            </Link>
          </p>
        )}
      </div>
      <div className="mt-4 flex items-center justify-between gap-2 border-t pt-3">
        <p className="min-w-0 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Locum questions:</span>{" "}
          {w.locum_questions?.length
            ? `${w.locum_questions.length} set for this ward`
            : w.original_locum_questions
              ? "standard questions"
              : "none"}
        </p>
        {canManage && (
          <button
            type="button"
            onClick={onQuestions}
            aria-label={`Set locum questions for ${w.name}`}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium hover:bg-muted"
          >
            <ClipboardList className="h-3.5 w-3.5" /> Set questions
          </button>
        )}
      </div>
    </div>
  );
}

function AddWardModal({ facility, onClose }: { facility: string; onClose: () => void }) {
  const qc = useQueryClient();
  const selectedFacility = facility.trim();
  const [form, setForm] = useState({ name: "" });
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!selectedFacility) {
      toast.error("Select a facility before adding a ward");
      return;
    }
    setBusy(true);
    try {
      await api.post("/wards", { ...form, facility: selectedFacility });
      toast.success("Ward added");
      logAudit("Added ward", form.name);
      await refreshWardQueries(qc);
      onClose();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Failed to add ward");
    } finally {
      setBusy(false);
    }
  }

  const inputCls =
    "w-full h-10 px-3 rounded-md border bg-card text-sm outline-none focus:ring-2 focus:ring-ring";

  return (
    <Modal title="Add ward" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label htmlFor="ward-facility" className="text-sm font-medium">
            Facility / branch
          </label>
          <input
            id="ward-facility"
            type="text"
            readOnly
            value={selectedFacility}
            className={`${inputCls} bg-muted/40`}
          />
        </div>
        <div>
          <label htmlFor="ward-name" className="text-sm font-medium">
            Ward name
          </label>
          <input
            id="ward-name"
            type="text"
            required
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            className={inputCls}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          After adding the ward, set its minimum staffing on the Scheduling page (Ward
          requirements).
        </p>
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="h-9 px-4 rounded-md border bg-card text-sm"
          >
            Cancel
          </button>
          <button
            disabled={busy}
            type="submit"
            className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-sm inline-flex items-center gap-2"
          >
            {busy && <Loader2 className="h-3 w-3 animate-spin" />} Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

function EditWardModal({
  ward,
  facilityOptions,
  onClose,
}: {
  ward: Ward;
  facilityOptions: string[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const editFacilityOptions = useMemo(() => {
    const names = new Set(facilityOptions);
    if (ward.facility?.trim()) names.add(ward.facility.trim());
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [facilityOptions, ward.facility]);
  const [form, setForm] = useState({
    name: ward.name,
    facility: ward.facility ?? "",
  });
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const facility = form.facility.trim();
    if (!facility) {
      toast.error("Facility or branch name is required");
      return;
    }
    setBusy(true);
    try {
      await api.patch(`/wards/${ward.id}`, { ...form, facility });
      toast.success("Ward updated");
      logAudit("Updated ward", form.name);
      await refreshWardQueries(qc);
      onClose();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Failed to update ward");
    } finally {
      setBusy(false);
    }
  }

  const inputCls =
    "w-full h-10 px-3 rounded-md border bg-card text-sm outline-none focus:ring-2 focus:ring-ring";

  return (
    <Modal title={`Edit "${ward.name}"`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label htmlFor="edit-ward-name" className="text-sm font-medium">
            Ward name
          </label>
          <input
            id="edit-ward-name"
            type="text"
            required
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="edit-ward-facility" className="text-sm font-medium">
            Facility / branch
          </label>
          <select
            id="edit-ward-facility"
            required
            value={form.facility}
            onChange={(e) => setForm({ ...form, facility: e.target.value })}
            className={inputCls}
          >
            <option value="">Select facility</option>
            {editFacilityOptions.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </div>
        {form.facility !== (ward.facility ?? "") && (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            Moving the ward removes its staffing requirements and pattern from{" "}
            {ward.facility || "its current site"}&apos;s scheduling rules. Set them again for the
            new site on the Scheduling page.
          </p>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="h-9 px-4 rounded-md border bg-card text-sm"
          >
            Cancel
          </button>
          <button
            disabled={busy}
            type="submit"
            className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-sm inline-flex items-center gap-2"
          >
            {busy && <Loader2 className="h-3 w-3 animate-spin" />} Save changes
          </button>
        </div>
      </form>
    </Modal>
  );
}
