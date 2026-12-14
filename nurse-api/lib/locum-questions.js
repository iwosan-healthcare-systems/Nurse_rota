// The questions a locum request asks for its ward. Each hospital sets its own
// per ward on the Wards page (wards.locum_questions). Lagoon's wards without
// their own keep its original census questions (lib/ward-assessment.js); other
// hospitals' wards without their own ask nothing.
const { usesLagoonDefaults } = require("./hospital-defaults");

const QUESTION_TYPES = ["number", "yes_no", "text"];
const MAX_QUESTIONS = 20;

// A saved question list: null (not set) or a cleaned list. Throws a 400 error.
function cleanQuestions(value) {
  if (value === null || value === undefined) return null;
  const fail = (message) => {
    throw Object.assign(new Error(message), { status: 400 });
  };
  if (!Array.isArray(value)) fail("Questions must be a list");
  if (value.length > MAX_QUESTIONS) fail(`A ward can have up to ${MAX_QUESTIONS} questions`);
  const ids = new Set();
  const texts = new Set();
  return value.map((item, i) => {
    const at = `Question ${i + 1}`;
    const question = typeof item?.question === "string" ? item.question.trim() : "";
    if (!question || question.length > 200) fail(`${at}: enter 1–200 characters`);
    if (texts.has(question.toLowerCase())) fail(`${at}: this question is listed twice`);
    texts.add(question.toLowerCase());
    if (typeof item.id !== "string" || !/^[\w-]{1,64}$/.test(item.id) || ids.has(item.id))
      fail(`${at}: invalid question`);
    ids.add(item.id);
    if (!QUESTION_TYPES.includes(item.type)) fail(`${at}: choose an answer type`);
    return { id: item.id, question, type: item.type, required: item.required !== false };
  });
}

// { original: true } for Lagoon's original questions, else { questions }.
async function wardQuestions(db, facility, ward) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT h.id AS hospital_id, w.locum_questions
     FROM (SELECT app_current_hospital() AS id) h
     LEFT JOIN LATERAL (
       SELECT locum_questions FROM wards
       WHERE name = $2 AND (facility = $1 OR facility IS NULL)
       ORDER BY facility NULLS LAST LIMIT 1) w ON true`,
    [facility, ward],
  );
  if (row?.locum_questions) return { original: false, questions: row.locum_questions };
  return { original: usesLagoonDefaults(row?.hospital_id), questions: [] };
}

// { answers: [{ id, question, type, answer }], error } from a request body's
// { [question id]: answer }.
function readAnswers(questions, given) {
  const answers = [];
  for (const { id, question, type, required } of questions) {
    const raw = given && typeof given === "object" ? given[id] : undefined;
    const text = raw === undefined || raw === null ? "" : String(raw).trim();
    if (!text) {
      if (required) return { error: `Answer the question: ${question}` };
      continue;
    }
    let answer = text;
    if (type === "number") {
      answer = Number(text);
      if (!Number.isInteger(answer) || answer < 0 || answer > 1000000)
        return { error: `Answer with a whole number: ${question}` };
    } else if (type === "yes_no") {
      if (!["yes", "no"].includes(text.toLowerCase()))
        return { error: `Answer yes or no: ${question}` };
      answer = text.toLowerCase() === "yes" ? "Yes" : "No";
    } else if (text.length > 500)
      return { error: `Keep the answer under 500 characters: ${question}` };
    answers.push({ id, question, type, answer });
  }
  return { answers };
}

module.exports = { cleanQuestions, wardQuestions, readAnswers };
