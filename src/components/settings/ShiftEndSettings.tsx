import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { logAudit } from "@/lib/audit";
import {
  SHIFT_END_LIMITS,
  SHIFT_END_QUERY_KEY,
  shiftEndDraft,
  shiftEndFromDraft,
  type ShiftEndDraft,
  type ShiftEndSettings,
  useShiftEndSettings,
} from "@/lib/shift-end";

type Draft = ShiftEndDraft;

const MODES: { value: ShiftEndSettings["mode"]; label: string; hint: string }[] = [
  {
    value: "auto",
    label: "Automatic",
    hint: "The system ends every shift at its scheduled end and records the hours.",
  },
  {
    value: "manual",
    label: "Manual clock-out",
    hint: "Staff end their own shift, also after the scheduled end. A late clock-out asks for a reason, and the extra time goes for overtime approval (Reports → Clock-outs & Overtime).",
  },
];

/** The mode choice and its numbers (shared by System Settings and the hospital setup wizard). */
export function ShiftEndFields({
  value,
  onChange,
  disabled = false,
  idPrefix = "shift-end",
}: {
  value: Draft;
  onChange: (next: Draft) => void;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const [graceMin, graceMax] = SHIFT_END_LIMITS.late_grace_minutes;
  const [forgotMin, forgotMax] = SHIFT_END_LIMITS.close_forgotten_after_hours;
  const input =
    "h-9 w-24 rounded-md border bg-background px-3 text-sm text-right outline-none focus:ring-2 focus:ring-ring disabled:opacity-60";
  return (
    <div className="space-y-4">
      <fieldset className="space-y-2" disabled={disabled}>
        <legend className="mb-1 text-sm font-medium">How shifts end</legend>
        {MODES.map((m) => (
          <label key={m.value} className="flex items-start gap-2.5 text-sm">
            <input
              type="radio"
              name={`${idPrefix}-mode`}
              className="mt-1"
              checked={value.mode === m.value}
              onChange={() => onChange({ ...value, mode: m.value })}
            />
            <span>
              <span className="font-medium">{m.label}</span>
              <span className="block text-xs text-muted-foreground">{m.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {value.mode === "manual" && (
        <div className="ml-6 space-y-3 border-l pl-4">
          <label className="flex flex-wrap items-center gap-3 text-sm">
            <span className="min-w-64">
              Grace period before a clock-out counts as late
              <span className="block text-xs text-muted-foreground">
                {graceMin}–{graceMax} minutes after the scheduled end. Overtime is counted from the
                scheduled end.
              </span>
            </span>
            <input
              id={`${idPrefix}-grace`}
              type="number"
              min={graceMin}
              max={graceMax}
              disabled={disabled}
              value={value.grace}
              onChange={(e) => onChange({ ...value, grace: e.target.value })}
              className={input}
            />
            <span className="text-xs text-muted-foreground">minutes</span>
          </label>
          <label className="flex flex-wrap items-center gap-3 text-sm">
            <span className="min-w-64">
              Close a shift nobody clocked out of after
              <span className="block text-xs text-muted-foreground">
                {forgotMin}–{forgotMax} hours past the scheduled end. Hours are credited to the
                scheduled end, with no overtime, and it shows as "Not clocked out" in Reports.
              </span>
            </span>
            <input
              id={`${idPrefix}-forgotten`}
              type="number"
              min={forgotMin}
              max={forgotMax}
              disabled={disabled}
              value={value.forgotten}
              onChange={(e) => onChange({ ...value, forgotten: e.target.value })}
              className={input}
            />
            <span className="text-xs text-muted-foreground">hours</span>
          </label>
        </div>
      )}
    </div>
  );
}

/** System Settings → Shift End. */
export function ShiftEndSettingsCard() {
  const qc = useQueryClient();
  const { settings, isLoading } = useShiftEndSettings();
  const [draft, setDraft] = useState<Draft>(() => shiftEndDraft(settings));
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!isLoading) setDraft(shiftEndDraft(settings));
  }, [isLoading, settings]);
  const next = shiftEndFromDraft(draft);
  const changed =
    !!next &&
    (next.mode !== settings.mode ||
      next.late_grace_minutes !== settings.late_grace_minutes ||
      next.close_forgotten_after_hours !== settings.close_forgotten_after_hours);

  async function save() {
    if (!next) return;
    setSaving(true);
    try {
      await api.put("/portal-settings/shift_end_settings", { value: next });
      qc.setQueryData(SHIFT_END_QUERY_KEY, next);
      logAudit(
        "Updated shift end settings",
        next.mode === "manual"
          ? `Manual clock-out · late after ${next.late_grace_minutes} min · close forgotten after ${next.close_forgotten_after_hours} h`
          : "Automatic end at the scheduled time",
      );
      toast.success("Shift end settings saved");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save the shift end settings");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-xl border bg-card overflow-hidden mt-4">
      <div className="px-5 py-4 border-b">
        <h2 className="text-sm font-semibold">Shift End</h2>
        <p className="text-xs text-muted-foreground mt-0.5">
          Whether shifts end automatically at the scheduled time or staff clock out themselves.
          Applies to every site in this hospital from the next clock-out.
        </p>
      </div>
      <div className="px-5 py-4 space-y-4">
        <ShiftEndFields value={draft} onChange={setDraft} disabled={saving || isLoading} />
        {!next && (
          <p className="text-xs text-destructive">Enter whole numbers within the ranges shown.</p>
        )}
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => void save()}
            disabled={!changed || saving}
            className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </section>
  );
}
