import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const {
  cleanQuestions,
  readAnswers,
  wardQuestions,
} = require("../nurse-api/lib/locum-questions.js");
const q = (id, question, type = "number", required = true) => ({ id, question, type, required });

test("question lists are checked and tidied before saving", () => {
  assert.equal(cleanQuestions(null), null);
  assert.deepEqual(cleanQuestions([]), []);
  assert.deepEqual(cleanQuestions([{ id: "a", question: " Beds free? ", type: "number" }]), [
    q("a", "Beds free?"),
  ]);
  for (const bad of [
    "x",
    [q("a", "")],
    [q("a", "Beds?"), q("b", "beds?")],
    [q("a", "Beds?"), q("a", "Other?")],
    [q("a", "Beds?", "date")],
    Array.from({ length: 21 }, (_, i) => q(`q${i}`, `Question ${i}`)),
  ])
    assert.throws(
      () => cleanQuestions(bad),
      (e) => e.status === 400,
    );
});

test("answers are kept with their question; missing or invalid ones are refused", () => {
  const list = [q("a", "Beds?"), q("b", "Ventilator?", "yes_no"), q("c", "Notes", "text", false)];
  assert.deepEqual(readAnswers(list, { a: "0", b: "yes", z: "ignored" }).answers, [
    { id: "a", question: "Beds?", type: "number", answer: 0 },
    { id: "b", question: "Ventilator?", type: "yes_no", answer: "Yes" },
  ]);
  assert.match(readAnswers(list, { a: "2" }).error, /Ventilator/);
  assert.match(readAnswers(list, { a: "2.5", b: "no" }).error, /whole number/);
  assert.match(readAnswers(list, { a: "2", b: "maybe" }).error, /yes or no/);
  assert.match(readAnswers(list, undefined).error, /Beds/);
});

test("only Lagoon's wards fall back to the original questions", async () => {
  const db = (row) => ({ query: async () => ({ rows: [row] }) });
  const LAGOON = "00000000-0000-4000-8000-000000000001";
  const OTHER = "00000000-0000-4000-8000-000000000002";
  const ask = (hospital_id, locum_questions) =>
    wardQuestions(db({ hospital_id, locum_questions }), "Main", "ICU");
  assert.deepEqual(await ask(LAGOON, null), { original: true, questions: [] });
  assert.deepEqual(await ask(OTHER, null), { original: false, questions: [] });
  assert.deepEqual(await ask(LAGOON, [q("a", "Beds?")]), {
    original: false,
    questions: [q("a", "Beds?")],
  });
  assert.equal((await ask(LAGOON, [])).original, false, "An empty list asks nothing");
});
