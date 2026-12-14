// Facility-wide scheduling groups for staff roles. A facility's latest activated
// configuration assigns each role an approval group; roles it does not list,
// and facilities without one, keep the legacy role-name matching.
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import {
  isGlobalHead as legacyIsGlobalHead,
  isInternType as legacyIsInternType,
  isMatron as legacyIsMatron,
  isNAType,
  isPorterType as legacyIsPorterType,
} from "@/lib/auto-schedule";

// "na": nursing assistants, at sites that schedule them separately from wards.
export type RoleGroup = "matron" | "head" | "porter" | "intern" | "na";
export const ROLE_GROUPS: RoleGroup[] = ["matron", "head", "porter", "intern", "na"];
export const ROLE_GROUP_LABELS: Record<RoleGroup, string> = {
  matron: "Matron",
  head: "Coverage Nurse",
  porter: "Porter",
  intern: "Nurse Intern",
  na: "Nursing Assistant",
};
type GroupsByRole = Record<string, RoleGroup | null>;
type FacilityRoleGroups = Record<string, GroupsByRole>;
// Each facility's groups over time, newest first (null: no rules in use yet).
type RoleGroupTimeline = Record<string, { from: string; roles: GroupsByRole | null }[]>;

// Loaded once by AppShell before any page renders, so page memos never see an
// empty mapping. Configuration activations are rare; a reload picks them up.
let configured: FacilityRoleGroups = {};
let timeline: RoleGroupTimeline = {};

export function useConfiguredRoleGroups(enabled: boolean) {
  return useQuery({
    queryKey: ["scheduling-role-groups"],
    enabled,
    staleTime: Infinity,
    queryFn: async () => {
      const result = await api
        .get<{
          facilities: FacilityRoleGroups;
          timeline?: RoleGroupTimeline;
        }>("/scheduling/role-groups?date=9999-12-31")
        .catch(() => ({ facilities: {}, timeline: {} }));
      configured = result.facilities;
      timeline = result.timeline ?? {};
      return result.facilities;
    },
  });
}

function legacyRoleGroup(role: string): RoleGroup | null {
  if (legacyIsMatron(role)) return "matron";
  if (legacyIsGlobalHead(role)) return "head";
  if (legacyIsPorterType(role)) return "porter";
  if (legacyIsInternType(role)) return "intern";
  return null;
}

/**
 * The facility-wide group of a role, or null for ward staff. Give `date` (the
 * rota period's start) to use the rules that period was made with; otherwise the
 * latest rules apply.
 */
export function roleGroupOf(
  role: string | null | undefined,
  facility?: string | null,
  date?: string,
): RoleGroup | null {
  const name = (role ?? "").trim();
  const key = name.toLowerCase();
  if (facility) {
    const history = date ? timeline[facility] : undefined;
    const groups = history
      ? (history.find((entry) => entry.from <= date!)?.roles ?? undefined)
      : configured[facility];
    if (groups && Object.hasOwn(groups, key)) return groups[key];
  } else {
    // Without a facility, use a configured group only when every facility listing the role agrees.
    const listed = Object.values(configured).filter((groups) => Object.hasOwn(groups, key));
    if (listed.length && listed.every((groups) => groups[key] === listed[0][key]))
      return listed[0][key];
  }
  return legacyRoleGroup(name);
}

export const isMatron = (role: string, facility?: string | null) =>
  roleGroupOf(role, facility) === "matron";
export const isGlobalHead = (role: string, facility?: string | null) =>
  roleGroupOf(role, facility) === "head";
export const isPorterType = (role: string, facility?: string | null) =>
  roleGroupOf(role, facility) === "porter";
export const isInternType = (role: string, facility?: string | null) =>
  roleGroupOf(role, facility) === "intern";

/** The group of a rota cell without a ward. Nursing assistants normally belong to
 * a ward, so a ward-less one is on a separate assistants' schedule. */
export const unitGroupOf = (role: string, facility?: string | null): RoleGroup | null =>
  roleGroupOf(role, facility) ?? (isNAType(role) ? "na" : null);
