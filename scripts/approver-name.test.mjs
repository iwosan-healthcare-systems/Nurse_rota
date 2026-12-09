import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const { approverNameFor } = await import(
  `data:text/javascript;base64,${Buffer.from(
    ts.transpileModule(
      readFileSync(new URL("../src/lib/approver-name.ts", import.meta.url), "utf8"),
      {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      },
    ).outputText,
  ).toString("base64")}`
);

const labels = {
  admin: "System Administrator",
  cno: "Chief Nursing Officer",
  chief_matron: "Chief Matron",
  director_nursing: "Director of Nursing",
};
const label = (key) => labels[key] ?? key;
const hospital =
  (...roles) =>
  (key) =>
    roles.includes(key);

test("a hospital with a CNO holding the permission keeps saying CNO", () => {
  assert.equal(approverNameFor(["admin", "cno"], hospital("admin", "cno"), label), "CNO");
});

test("without a CNO, the role that holds the permission is named instead", () => {
  const noCno = hospital("admin", "chief_matron", "director_nursing");
  assert.equal(approverNameFor(["admin", "cno"], noCno, label), "System Administrator");
  assert.equal(
    approverNameFor(["admin", "cno", "director_nursing"], noCno, label),
    "Director of Nursing",
  );
  assert.equal(
    approverNameFor(["admin", "chief_matron", "director_nursing"], noCno, label),
    "Chief Matron / Director of Nursing",
  );
});

test("a CNO without the permission isn't named", () => {
  assert.equal(
    approverNameFor(["admin", "chief_matron"], hospital("admin", "cno", "chief_matron"), label),
    "Chief Matron",
  );
});
