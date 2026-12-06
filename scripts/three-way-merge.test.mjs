import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
const require = createRequire(import.meta.url);
const { merge, equal } = require("../nurse-api/lib/three-way-merge.js");

const byId = (path, item) => (item && item.id != null ? item.id : null);

test("unchanged in the file keeps this environment's edit", () => {
  assert.equal(merge(5, 5, 7), 7);
  assert.deepEqual(merge({ a: 1, b: 2 }, { a: 1, b: 2 }, { a: 1, b: 9 }), { a: 1, b: 9 });
});

test("changed in the file replaces only what changed", () => {
  assert.equal(merge(5, 6, 5), 6);
  assert.deepEqual(merge({ a: 1, b: 2 }, { a: 3, b: 2 }, { a: 1, b: 9 }), { a: 3, b: 9 });
});

test("changed in both: the file's newer value wins", () => {
  assert.equal(merge(5, 6, 7), 6);
});

test("first import (no base): the file wins where different, local-only kept", () => {
  assert.deepEqual(merge(undefined, { a: 1, b: 2 }, { a: 5, c: 3 }), { a: 1, b: 2, c: 3 });
  assert.deepEqual(merge(undefined, { a: 1 }, undefined), { a: 1 });
});

test("identified lists merge item by item", () => {
  const base = [
    { id: "m", start: "08:00" },
    { id: "n", start: "20:00" },
  ];
  const file = [
    { id: "m", start: "07:30" }, // changed in the file
    { id: "n", start: "20:00" },
    { id: "e", start: "14:00" }, // new in the file
  ];
  const here = [
    { id: "m", start: "08:00" },
    { id: "n", start: "21:00" }, // edited here
    { id: "x", start: "10:00" }, // only here
  ];
  assert.deepEqual(merge(base, file, here, byId), [
    { id: "m", start: "07:30" },
    { id: "n", start: "21:00" },
    { id: "e", start: "14:00" },
    { id: "x", start: "10:00" },
  ]);
});

test("removed from the file: removed here only if unchanged here", () => {
  const base = [
    { id: "a", v: 1 },
    { id: "b", v: 1 },
  ];
  const file = [];
  assert.deepEqual(
    merge(
      base,
      file,
      [
        { id: "a", v: 1 },
        { id: "b", v: 2 },
      ],
      byId,
    ),
    [{ id: "b", v: 2 }],
  );
  assert.deepEqual(merge({ k: 1, j: 2 }, { j: 2 }, { k: 1, j: 2 }), { j: 2 });
  assert.deepEqual(merge({ k: 1 }, {}, { k: 3 }), { k: 3 });
});

test("unidentified lists are taken whole", () => {
  assert.deepEqual(merge([1, 2], [1, 2, 3], [1]), [1, 2, 3]);
  assert.deepEqual(merge([1, 2], [1, 2], [1]), [1]);
});

test("equal compares deeply and ignores key order", () => {
  assert.ok(equal({ a: [1, { b: 2 }], c: 3 }, { c: 3, a: [1, { b: 2 }] }));
  assert.ok(!equal({ a: 1 }, { a: 1, b: 2 }));
});

test("changes on both sides are recorded as conflicts and decided by choice", () => {
  const record = (resolve) => {
    const ctx = { conflicts: [], resolve };
    const value = merge(
      { icu: 5, theatre: 2 },
      { icu: 4, theatre: 3 },
      { icu: 6, theatre: 2 },
      undefined,
      ["wards"],
      ctx,
    );
    return { value, conflicts: ctx.conflicts };
  };
  const unanswered = record(() => undefined);
  assert.deepEqual(unanswered.conflicts, [{ path: ["wards", "icu"], test: 4, live: 6 }]);
  assert.deepEqual(unanswered.value, { icu: 4, theatre: 3 }, "Unanswered shows the test value");
  assert.deepEqual(record(() => "live").value, { icu: 6, theatre: 3 });
  assert.deepEqual(record(() => "test").value, { icu: 4, theatre: 3 });
});

test("no conflict when only one side changed or both made the same change", () => {
  const ctx = { conflicts: [] };
  merge({ a: 1, b: 1, c: 1 }, { a: 2, b: 1, c: 3 }, { a: 1, b: 5, c: 3 }, undefined, [], ctx);
  assert.deepEqual(ctx.conflicts, []);
});

test("removed here but changed in the file is a conflict", () => {
  const ctx = { conflicts: [], resolve: () => "live" };
  const value = merge({ a: 1, b: 1 }, { a: 1, b: 2 }, { a: 1 }, undefined, [], ctx);
  assert.deepEqual(ctx.conflicts, [{ path: ["b"], test: 2, live: null }]);
  assert.deepEqual(value, { a: 1 }, "Keeping live keeps it removed");
});
