import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { jobRoles } = require("../nurse-api/lib/job-roles.js");
const LAGOON = "00000000-0000-4000-8000-000000000001";
const OTHER = "11111111-1111-4111-8111-111111111111";
const db = (hospital_id, enabled, sites = {}) => ({
  query: async (sql) => ({
    rows: sql.includes("app_role_enabled")
      ? enabled.map((key) => ({ key, hospital_id }))
      : Object.entries(sites).map(([facility, names]) => ({
          facility,
          roles: names.map((name) => ({ name })),
        })),
  }),
});
const BASIC = ["admin", "nurse", "chief_matron", "nursing_assistant", "porter"];

test("a hospital is offered only the roles it uses", async () => {
  assert.deepEqual((await jobRoles(db(OTHER, BASIC))).default, [
    "Nurse",
    "Matron",
    "Nursing Assistant",
    "Porter",
  ]);
});

test("a site's scheduling rules decide its roles, without roles the hospital turned off", async () => {
  const { sites } = await jobRoles(
    db(OTHER, ["admin", "nurse", "chief_matron", "surgical_nurse"], {
      Main: ["Nurse", "Matron", "Porter", "Theatre Lead", "Porter - Day"],
    }),
  );
  assert.deepEqual(sites.Main.active, ["Nurse", "Matron", "Theatre Lead"]);
  assert.deepEqual(sites.Main.unscheduled, ["Surgical Nurse"], "Used, but not schedulable yet");
});

test("Lagoon without saved rules keeps its full list", async () => {
  const all = [...BASIC, "surgical_nurse", "head_nurse"];
  assert.equal((await jobRoles(db(LAGOON, all))).default.length, 11);
});
