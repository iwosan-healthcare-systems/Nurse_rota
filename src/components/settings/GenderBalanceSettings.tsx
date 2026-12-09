import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Users } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { logAudit } from "@/lib/audit";
import {
  GENDER_BALANCE_PARTS,
  GENDER_BALANCE_QUERY_KEY,
  type GenderBalance,
  useGenderBalance,
} from "@/lib/gender-balance";

/** The on/off switch and its three parts (shared by this card and the hospital setup wizard). */
export function GenderBalanceFields({
  value,
  onChange,
  disabled = false,
}: {
  value: GenderBalance;
  onChange: (next: GenderBalance) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-3">
      <label className="flex items-start gap-3 text-sm">
        <Switch
          checked={value.enabled}
          disabled={disabled}
          onCheckedChange={(enabled) => onChange({ ...value, enabled })}
          aria-label="Use the gender mix features on the rota"
        />
        <span>
          <span className="font-medium">Gender mix on the rota</span>
          <span className="block text-xs text-muted-foreground">
            Optional. Off means the rota shows nothing about gender.
          </span>
        </span>
      </label>
      {value.enabled && (
        <div className="ml-12 space-y-2.5 border-l pl-4">
          {GENDER_BALANCE_PARTS.map((part) => (
            <label key={part.key} className="flex items-start gap-3 text-sm">
              <Switch
                checked={value[part.key]}
                disabled={disabled}
                onCheckedChange={(on) => onChange({ ...value, [part.key]: on })}
                aria-label={part.label}
              />
              <span>
                <span className="font-medium">{part.label}</span>
                <span className="block text-xs text-muted-foreground">{part.hint}</span>
              </span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Scheduling page card. Hospital-wide (every site), saved straight away.
 * Administrators change it; others with access to the page see what is set.
 */
export function GenderBalanceCard({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const { settings } = useGenderBalance();
  const [saving, setSaving] = useState(false);

  async function save(next: GenderBalance) {
    setSaving(true);
    try {
      await api.put("/portal-settings/gender_balance", { value: next });
      qc.setQueryData(GENDER_BALANCE_QUERY_KEY, next);
      logAudit(
        "Updated gender mix settings",
        next.enabled
          ? `On · ${GENDER_BALANCE_PARTS.filter((p) => next[p.key])
              .map((p) => p.label)
              .join("; ")}`
          : "Off",
      );
      toast.success("Gender mix settings saved");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save the gender mix settings");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="mb-6 rounded-xl border bg-card p-5">
      <div className="mb-4 flex items-start gap-3">
        <Users className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <div>
          <h2 className="text-sm font-semibold">Gender mix</h2>
          <p className="text-xs text-muted-foreground">
            Applies to every site in this hospital. Record each person's gender on the Staff page
            for the counts and warnings to be accurate.
            {!canEdit && " Only an administrator can change this."}
          </p>
        </div>
      </div>
      <GenderBalanceFields value={settings} onChange={save} disabled={!canEdit || saving} />
    </section>
  );
}
