import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import ts from "typescript";
const require = createRequire(import.meta.url);
const {
  seedConfiguration,
  validateConfiguration,
} = require("../nurse-api/lib/scheduling-configuration.js");
const { generateConfiguredPreview } = require("../nurse-api/lib/configured-scheduler.js");
const { activeRequirements } = require("../nurse-api/lib/assistant-schedule.js");
const { staffingSummary } = require("../nurse-api/lib/ward-staffing.js");
const {
  snapshotRoleGroups,
  unitGroupResolver,
  roleGroupTimeline,
} = require("../nurse-api/lib/role-groups.js");
const client = await import(
  `data:text/javascript;base64,${Buffer.from(
    ts.transpileModule(
      readFileSync(new URL("../src/lib/scheduling-configuration.ts", import.meta.url), "utf8"),
      { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
    ).outputText,
  ).toString("base64")}`
);

const facility = {
  organization_id: "11111111-1111-4111-8111-111111111111",
  legacy_facility: "Main",
  timezone: "Africa/Lagos",
};
const wards = ["ICU", "GOPD"].map((name, i) => ({
  id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${i}`,
  name,
  min_morning_nurses: 1,
  min_morning_na: 1,
  min_night_nurses: 1,
  min_night_na: 1,
}));
const staff = (role, ward, n) => ({
  id: `bbbbbbbb-bbbb-4bbb-8bbb-00000000000${n}`,
  name: `${role} ${n}`,
  role,
  ward,
  facility: "Main",
  is_active: true,
  target_hours: 160,
});
const nurses = [
  ...[1, 2].map((n) => staff("Nurse", "ICU", n)),
  ...[3, 4].map((n) => staff("Nursing Assistant", "ICU", n)),
  ...[5, 6].map((n) => staff("Nursing Assistant", "GOPD", n)),
];
const tied = seedConfiguration(facility, wards, ["Nurse", "Nursing Assistant"]);
const preview = (configuration) =>
  generateConfiguredPreview({ configuration, facility, wards, nurses, startDate: "2027-02-01" });
const isAssistant = (a) => Number(a.nurseId.at(-1)) >= 3;

test("assistants tied to wards work and count in their ward", () => {
  assert.equal(client.assistantsSeparate(tied), false);
  const result = preview(tied);
  assert.ok(result.assignments.filter(isAssistant).every((a) => a.wardId));
  assert.ok(
    result.diagnostics.some((d) => d.category === "na"),
    "Wards are checked for assistants",
  );
});

test("a separate schedule spreads assistants across the site and frees wards of them", () => {
  const separate = client.setAssistantsSeparate(tied, true);
  assert.deepEqual(validateConfiguration(separate, wards), { valid: true, errors: [] });
  assert.equal(client.assistantsSeparate(separate), true);
  assert.equal(client.wardsNeedAssistants(separate), false);
  const result = preview(separate);
  const own = result.assignments.filter(isAssistant);
  assert.ok(own.length && own.every((a) => a.wardId === null));
  assert.ok(result.assignments.filter((a) => !isAssistant(a)).every((a) => a.wardId));
  assert.ok(!result.diagnostics.some((d) => d.category === "na"));
  // All four rotate as one group: somebody is on duty every day.
  for (const date of result.dates)
    assert.ok(
      own.some((a) => a.date === date && a.shift !== "OFF"),
      date,
    );
  // Ward minimums are kept but not shown or checked until tied again.
  assert.deepEqual(separate.requirements, tied.requirements);
  assert.ok(activeRequirements(separate).every((r) => r.category === "nurse"));
  assert.ok(staffingSummary(separate, wards[0].id).every((s) => s.na.max === 0));
  assert.deepEqual(client.setAssistantsSeparate(separate, false), tied);
});

test("assistants set across the facility before this option count as separate", () => {
  // The older per-role choice also cleared the category and kept the ward group.
  const older = {
    ...tied,
    roles: tied.roles.map((r) =>
      r.category === "na"
        ? { ...r, scope: "facility", category: "none", useWardPattern: false }
        : r,
    ),
  };
  assert.equal(client.assistantsSeparate(older), true);
  assert.equal(client.wardsNeedAssistants(older), false);
  assert.ok(activeRequirements(older).every((r) => r.category === "nurse"));
  assert.ok(!preview(older).diagnostics.some((d) => d.category === "na"));
  assert.equal(snapshotRoleGroups(older)["nursing assistant"], "na", "They get their own rota");
  assert.deepEqual(client.setAssistantsSeparate(older, false), tied);
});

test("day-only assistants keep their own pattern when tied back to wards", () => {
  const day = {
    ...tied,
    roles: tied.roles.map((r) =>
      r.category === "na"
        ? { ...r, allowedShifts: ["M"], patternId: "day_only", useWardPattern: false }
        : r,
    ),
  };
  assert.deepEqual(
    client.setAssistantsSeparate(client.setAssistantsSeparate(day, true), false),
    day,
  );
});

// Two rule changes: tied from January, separate from March.
const events = [
  { seq: 1, from: "2027-01-01", config: tied },
  { seq: 2, from: "2027-03-01", config: client.setAssistantsSeparate(tied, true) },
];
const db = {
  query: async (sql, params) => {
    if (sql.includes("DISTINCT effective_from"))
      return { rows: events.map((e) => ({ from: e.from })) };
    if (sql.includes("FROM scheduling_facilities"))
      return { rows: [{ id: "f", legacy_facility: "Main" }] };
    if (sql.includes("scheduling_policy_events")) {
      const e = events.filter((v) => v.from <= params[1]).at(-1);
      return { rows: e ? [{ state: "active", source_run_id: e.seq }] : [] };
    }
    return { rows: [{ configuration_snapshot: events[params[0] - 1].config }] };
  },
};

test("each rota period is grouped by the rules it was made with", async () => {
  const { Main } = await roleGroupTimeline(db);
  assert.deepEqual(
    Main.map((e) => [e.from, e.roles["nursing assistant"]]),
    [
      ["2027-03-01", "na"],
      ["2027-01-01", null],
    ],
  );
  assert.equal(snapshotRoleGroups(events[1].config)["nursing assistant"], "na");
});

test("cells without a ward belong to the assistants' rota, for any assistant role", async () => {
  const groupOf = await unitGroupResolver(db);
  assert.equal(groupOf("Nursing Assistant", "Main"), "na");
  assert.equal(groupOf("Nursing Assistant - Day", "Elsewhere"), "na");
  assert.equal(groupOf("Porter", "Main"), "porter");
  assert.equal(groupOf("Nurse", "Main"), null);
  assert.equal(groupOf(null, "Main"), null);
});
