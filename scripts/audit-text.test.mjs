import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
const js = (file) =>
  ts.transpileModule(readFileSync(new URL(`../src/lib/${file}.ts`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const url = (code) => `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
const { readableAudit } = await import(
  url(js("audit-text").replace('"@/lib/rota-window"', JSON.stringify(url(js("rota-window")))))
);
const id = (n) => `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`;
const [RUN, SITE, CONFIG, USER, A, B] = [1, 2, 3, 4, 5, 6].map(id);
const refs = {
  [RUN]: { label: "Euracare", start: "2026-12-01", end: "2026-12-31" },
  [SITE]: { label: "Euracare" },
  [USER]: { label: "Ada Obi" },
  [A]: { label: "Ngozi Eze", start: "2026-12-18" },
  [B]: { label: "Tolu Ade", start: "2026-12-18" },
};
const labels = {
  role: (k) => ({ admin: "System Administrator", nurse: "Nurse" })[k] ?? k,
  permission: (k) => ({ edit_rota: "Edit Rota" })[k] ?? k,
  group: (k) => ({ na: "Nursing Assistant" })[k],
};
const read = (...rows) =>
  readableAudit(
    rows.map(([action, target, extra], i) => ({
      id: String(i),
      actor_id: USER,
      actor_name: "Ekene",
      actor_role: null,
      action,
      target: target ?? null,
      created_at: "2026-12-14T10:00:00Z",
      ...extra,
    })),
    refs,
    labels,
  );
const line = (...row) => {
  const [e] = read(row);
  return e.detail ? `${e.title} | ${e.detail}` : e.title;
};

test("one rota generation reads as one entry with names, not ids", () => {
  const rows = read(
    [
      "Active configuration generated",
      `Policy ${id(9)}; run ${RUN}; 54 cells; staff addition from 2026-12-14`,
    ],
    [
      "Scheduling review run saved",
      `Run ${RUN}; facility ${SITE}; configuration ${CONFIG}; revision 19`,
    ],
    [
      "Generated rota draft with saved scheduling rules",
      "Adaeze Olisa, Esther Adamu · 2026-12-01 → 2026-12-31 · 54 cells",
      { actor_role: "admin" },
    ],
  );
  assert.deepEqual(
    rows.map((r) => r.technical),
    [true, true, false],
  );
  assert.equal(
    rows[0].detail,
    "Euracare · December 2026 · added staff from 14 Dec 2026 · 54 rota entries",
  );
  assert.equal(rows[1].detail, "Euracare · December 2026");
  assert.equal(rows[2].title, "Generated a draft rota");
  assert.equal(rows[2].detail, "Adaeze Olisa, Esther Adamu · December 2026 · 54 rota entries");
  assert.equal(rows[2].role, "System Administrator");
  assert.ok(rows[0].original.includes(RUN), "The stored wording stays available");
});

test("a server-recorded generation shows when nothing else records it", () => {
  const [only] = read(["Active configuration generated", `Policy ${id(9)}; run ${RUN}; 324 cells`]);
  assert.equal(only.technical, false);
  assert.equal(only.detail, "Euracare · December 2026 · 324 rota entries");
});

test("other entries stored with ids or codes read plainly", () => {
  assert.equal(
    line(
      "Scheduling configuration draft updated",
      `Scheduling configuration ${CONFIG}; facility ${SITE}; version 1; revision 20`,
    ),
    "Changed the scheduling rules | Euracare",
  );
  assert.equal(
    line(
      "Scheduling policy active",
      `Facility ${SITE}; event ${id(8)}; source ${RUN}; from 2027-01-01`,
    ),
    "Put the scheduling rules into use | Euracare · for rotas from 1 Jan 2027",
  );
  assert.equal(
    line("Swapped configured shifts", `${A} / ${B}`),
    "Swapped two shifts | Ngozi Eze (18 Dec 2026) ↔ Tolu Ade (18 Dec 2026)",
  );
  assert.equal(
    line("User capability override granted", `edit_rota → user ${USER}`),
    "Gave a user extra permissions | Ada Obi: Edit Rota",
  );
  assert.equal(
    line(
      "Rota auto-submitted (T-17 deadline)",
      "Euracare · na · 2027-01-01 → 2027-01-31 (1 cell(s))",
    ),
    "Submitted a rota for approval automatically at the deadline | Euracare · Nursing Assistant · January 2027 (1 rota entry)",
  );
  assert.equal(
    line("Leave approval reminders sent", "3 reminder(s)"),
    "Leave approval reminders sent | 3 reminders",
  );
  assert.equal(
    line("Created login", "Ada (a@x.ng) — role: nurse"),
    "Created login | Ada (a@x.ng) — role: Nurse",
  );
  assert.equal(line("Removed nurse", id(7)), "Removed nurse | a record that no longer exists");
  assert.equal(line("Added nurse", "Ada Obi"), "Added nurse | Ada Obi");
});

test("automatic actions are attributed to the system", () => {
  assert.equal(
    read(["Shifts auto-ended", "2 shift(s) closed", { actor_id: null, actor_name: "system" }])[0]
      .who,
    "System (automatic)",
  );
  assert.equal(
    read(["X", null, { actor_id: null, actor_name: null }])[0].who,
    "System (automatic)",
  );
  assert.equal(read(["X", null, { actor_name: null }])[0].who, "Unknown user");
});
