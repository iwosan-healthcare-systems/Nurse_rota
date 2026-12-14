// Locum request questions a hospital sets for its own wards (Wards page).
// Mirrors nurse-api/lib/locum-questions.js.
export type LocumQuestionType = "number" | "yes_no" | "text";
export type LocumQuestion = {
  id: string;
  question: string;
  type: LocumQuestionType;
  required: boolean;
};
export type LocumAnswer = {
  id: string;
  question: string;
  type: LocumQuestionType;
  answer: string | number;
};
export const QUESTION_TYPE_LABELS: Record<LocumQuestionType, string> = {
  number: "Number",
  yes_no: "Yes / No",
  text: "Short text",
};
export const MAX_LOCUM_QUESTIONS = 20;

/** The questions a ward has, as returned by GET /wards. */
export type WardQuestions = {
  locum_questions?: LocumQuestion[] | null;
  /** The ward has none of its own and asks Lagoon's original census questions. */
  original_locum_questions?: boolean;
  /** The ward can go back to the original questions (Lagoon only). */
  original_questions_available?: boolean;
};

/** First problem with a question list being edited, or null when it can be saved. */
export function questionsProblem(questions: LocumQuestion[]): string | null {
  const seen = new Set<string>();
  for (const [i, q] of questions.entries()) {
    const text = q.question.trim();
    if (!text) return `Enter question ${i + 1}, or remove it.`;
    if (text.length > 200) return `Question ${i + 1} is over 200 characters.`;
    if (seen.has(text.toLowerCase())) return `Question ${i + 1} is listed twice.`;
    seen.add(text.toLowerCase());
  }
  return null;
}

export const newQuestion = (question = "", type: LocumQuestionType = "number"): LocumQuestion => ({
  id: `q_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
  question,
  type,
  required: true,
});
