// Plain-language wording for the Audit Log page. Entries are stored as they were
// written and never changed; this only decides how they read.
import { rotaPeriodLabel } from "@/lib/rota-window";

export type AuditEntry = {
  id: string;
  actor_id: string | null;
  actor_name: string | null;
  actor_role: string | null;
  action: string;
  target: string | null;
  created_at: string;
};
/** Names of records mentioned by id (nurse-api/lib/audit-refs.js). */
export type AuditRefs = Record<string, { label: string; start?: string; end?: string }>;
export type AuditLabels = {
  role: (key: string) => string;
  permission: (key: string) => string;
  group: (key: string) => string | undefined;
};

const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const DAY = "\\d{4}-\\d{2}-\\d{2}";
const GONE = "a record that no longer exists";

const TITLES: [RegExp, string][] = [
  [
    /^(Scheduling review|Automatic scheduling) run saved$/,
    "Worked out a rota from the scheduling rules",
  ],
  [/^Active configuration generated$/, "Generated a draft rota"],
  [/^Configured rota draft created$/, "Generated a draft rota"],
  [
    /^Generated (facility-wide )?rota draft( with saved scheduling rules)?$/,
    "Generated a draft rota",
  ],
  [
    /^Generated draft (schedule )?for new\/reactivated/,
    "Generated shifts for new or returning staff",
  ],
  [
    /^Published draft (schedule )?for new\/reactivated/,
    "Published shifts for new or returning staff",
  ],
  [/^Rota auto-generated$/, "Generated a draft rota automatically"],
  [/^Rota auto-submitted/, "Submitted a rota for approval automatically at the deadline"],
  [/^Rota auto-published/, "Published a rota automatically at the deadline"],
  [/^Rota NOT auto-published/, "Rota not published: it was not approved by the deadline"],
  [/^Submitted (facility-wide )?rota for approval$/, "Submitted a rota for approval"],
  [/^Rota approved \(submitted\)$/, "Submitted a rota for approval"],
  [/^Rota approved/, "Approved a rota"],
  [/^Rota published$/, "Published a rota"],
  [/^Rota returned to draft/, "Returned a rota to draft for changes"],
  [/^Unpublished rota/, "Unpublished a rota and returned it to draft"],
  [/^Cleared draft shifts$/, "Cleared a draft rota"],
  [/^Scheduling configuration draft created$/, "Saved new scheduling rules"],
  [/^Scheduling configuration draft updated$/, "Changed the scheduling rules"],
  [/^Scheduling policy active$/, "Put the scheduling rules into use"],
  [/^Scheduling policy paused$/, "Paused rotas made from the scheduling rules"],
  [/^Swapped configured shifts$/, "Swapped two shifts"],
  [/^Period auto-closed$/, "Closed a rota period and saved everyone's hours"],
  [/^User capability override granted$/, "Gave a user extra permissions"],
  [/^User capability override revoked$/, "Removed a user's extra permissions"],
  [/^Leave entitlement cap changed$/, "Changed a leave entitlement"],
  [/^Leave entitlement cap override removed$/, "Removed a leave entitlement exception"],
  [/^Approved leave \(post-publish\)/, "Approved leave on a published rota"],
  [/^Ended shift \(admin\)$/, "Ended a nurse's shift"],
  [/^Reset password \(admin\)$/, "Reset a user's password"],
  [/^Changed password \(expiry\)$/, "Changed an expiring password"],
  [/^Bulk-generated logins$/, "Created logins in bulk"],
];

const day = (ymd: string) =>
  new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
const entries = (n: string | number) => `${n} rota ${Number(n) === 1 ? "entry" : "entries"}`;
const join = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" · ");

/** Dates, counts and ids as people write them. */
function tidy(text: string, refs: AuditRefs, labels: AuditLabels) {
  return text
    .replace(new RegExp(ID, "gi"), (id) => refs[id.toLowerCase()]?.label ?? GONE)
    .replace(new RegExp(`(${DAY})\\s*(?:→|to)\\s*(${DAY})`, "g"), (_, a: string, b: string) =>
      a === b ? day(a) : rotaPeriodLabel(a, b),
    )
    .replace(new RegExp(`\\b${DAY}\\b`, "g"), day)
    .replace(/(\d+) cell(?:\(s\)|s)?/g, (_, n: string) => entries(n))
    .replace(/\b(\d+)((?: [\w-]+)+)\(s\)/g, (_, n: string, words: string) =>
      Number(n) === 1 ? `1${words}` : `${n}${words}s`,
    )
    .replace(/\brole: ([a-z_]+)/g, (_, key: string) => `role: ${labels.role(key)}`)
    .split(" · ")
    .map((part) => labels.group(part.trim()) ?? part)
    .filter((part) => part.trim())
    .join(" · ");
}

const field = (target: string, name: string) =>
  target.match(new RegExp(`\\b${name} (${ID})`, "i"))?.[1].toLowerCase();

/** What an entry was about, or null when its title says it all. */
function details(entry: AuditEntry, refs: AuditRefs, labels: AuditLabels): string | null {
  const { action } = entry;
  const target = entry.target ?? "";
  const ref = (name: string) => refs[field(target, name) ?? ""];
  const run = ref("run");
  const period = run?.start && run.end ? rotaPeriodLabel(run.start, run.end) : null;
  const cells = target.match(/(\d+) cells/)?.[1];

  if (/run saved$/.test(action)) return join(ref("facility")?.label ?? run?.label, period);
  if (action === "Active configuration generated" || action === "Configured rota draft created") {
    const from = target.match(new RegExp(`staff addition from (${DAY})`))?.[1];
    return join(
      run?.label ?? ref("facility")?.label,
      period,
      from && `added staff from ${day(from)}`,
      cells && entries(cells),
    );
  }
  if (action.startsWith("Scheduling configuration draft")) return ref("facility")?.label ?? null;
  if (action.startsWith("Scheduling policy")) {
    const from = target.match(new RegExp(`from (${DAY})`))?.[1];
    // Pausing is stored as applying from 1900: it covers every period.
    return join(
      ref("Facility")?.label,
      from && from > "1900-12-31" && `for rotas from ${day(from)}`,
    );
  }
  if (action === "Swapped configured shifts") {
    const people = (target.match(new RegExp(ID, "gi")) ?? []).map((id) => {
      const shift = refs[id.toLowerCase()];
      return shift ? `${shift.label}${shift.start ? ` (${day(shift.start)})` : ""}` : GONE;
    });
    return people.join(" ↔ ");
  }
  const override = target.match(new RegExp(`^(.*) [→←] user (${ID})$`, "i"));
  if (override)
    return `${refs[override[2].toLowerCase()]?.label ?? GONE}: ${override[1]
      .split(", ")
      .map(labels.permission)
      .join(", ")}`;
  const leaveShifts = action.match(/^Approved leave \(post-publish\): (\d+)/)?.[1];
  if (leaveShifts)
    return join(target, `${leaveShifts} shift${leaveShifts === "1" ? "" : "s"} changed to leave`);
  return target ? tidy(target, refs, labels) : null;
}

export type ReadableEntry = AuditEntry & {
  who: string;
  role: string | null;
  title: string;
  detail: string | null;
  /** A background step of another entry, hidden unless asked for. */
  technical: boolean;
  original: string;
};

const GENERATED = "Generated rota draft with saved scheduling rules";

export function readableAudit(
  logs: AuditEntry[],
  refs: AuditRefs,
  labels: AuditLabels,
): ReadableEntry[] {
  // Generating a rota on the Rota page is recorded by the page (with the ward or
  // staff names) and by the server. The server's entry is then only a step.
  const alsoRecorded = (e: AuditEntry) => {
    const cells = e.target?.match(/(\d+) cells/)?.[1];
    return logs.some(
      (o) =>
        o.action === GENERATED &&
        o.actor_id === e.actor_id &&
        o.target?.endsWith(` ${cells} cells`) &&
        Math.abs(Date.parse(o.created_at) - Date.parse(e.created_at)) < 60_000,
    );
  };
  return logs.map((e) => {
    const system = e.actor_name === "system" || (!e.actor_name && !e.actor_id);
    return {
      ...e,
      who: system ? "System (automatic)" : (e.actor_name ?? "Unknown user"),
      role: e.actor_role ? labels.role(e.actor_role) : null,
      title:
        TITLES.find(([pattern]) => pattern.test(e.action))?.[1] ?? tidy(e.action, refs, labels),
      detail: details(e, refs, labels) || null,
      technical:
        /run saved$/.test(e.action) ||
        (e.action === "Active configuration generated" && alsoRecorded(e)),
      original: e.target ? `${e.action} — ${e.target}` : e.action,
    };
  });
}
