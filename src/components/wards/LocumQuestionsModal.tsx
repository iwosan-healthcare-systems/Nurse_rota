import { useState } from "react";
import { ArrowDown, ArrowUp, Loader2, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/routes/_app/staff";
import { api } from "@/lib/api";
import { logAudit } from "@/lib/audit";
import {
  MAX_LOCUM_QUESTIONS,
  QUESTION_TYPE_LABELS,
  newQuestion,
  questionsProblem,
  type LocumQuestion,
  type LocumQuestionType,
  type WardQuestions,
} from "@/lib/locum-questions";
import { assessmentQuestionsFor } from "@/lib/ward-assessment";

type Ward = { id: string; name: string; facility: string | null } & WardQuestions;

const input =
  "h-9 w-full rounded-md border bg-card px-3 text-sm outline-none focus:ring-2 focus:ring-ring";
const iconButton =
  "grid h-9 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-30";

/** The questions a ward asks now, as an editable list. */
const questionsOf = (ward: Ward): LocumQuestion[] =>
  ward.original_locum_questions
    ? assessmentQuestionsFor(ward.name).map((q) => newQuestion(q.question))
    : (ward.locum_questions ?? []);

/** Set the questions a locum request asks for a ward (Wards page). */
export function LocumQuestionsModal({
  ward,
  wards,
  onClose,
  onSaved,
}: {
  ward: Ward;
  wards: Ward[];
  onClose: () => void;
  onSaved: () => Promise<unknown>;
}) {
  const [questions, setQuestions] = useState<LocumQuestion[]>(() => questionsOf(ward));
  const [alsoFor, setAlsoFor] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const edit = (id: string, patch: Partial<LocumQuestion>) =>
    setQuestions((list) => list.map((q) => (q.id === id ? { ...q, ...patch } : q)));
  const move = (index: number, by: number) =>
    setQuestions((list) => {
      const next = [...list];
      [next[index], next[index + by]] = [next[index + by], next[index]];
      return next;
    });

  const others = wards.filter((w) => w.id !== ward.id);
  const copySources = others.filter((w) => w.locum_questions?.length);
  const label = (w: Ward) => (w.facility ? `${w.name} · ${w.facility}` : w.name);

  async function restoreOriginal() {
    if (!confirm(`Replace the questions for ${ward.name} with the standard ones?`)) return;
    setBusy(true);
    try {
      await api.patch(`/wards/${ward.id}`, { locum_questions: null });
      logAudit("Updated locum request questions", `${label(ward)} · standard questions`);
      toast.success("Standard questions restored");
      await onSaved();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to restore the questions");
    } finally {
      setBusy(false);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const problem = questionsProblem(questions);
    if (problem) return toast.error(problem);
    setBusy(true);
    try {
      const targets = [ward, ...others.filter((w) => alsoFor.includes(w.id))];
      for (const target of targets)
        await api.patch(`/wards/${target.id}`, { locum_questions: questions });
      logAudit(
        "Updated locum request questions",
        `${targets.map(label).join(", ")} · ${questions.length} question(s)`,
      );
      toast.success(
        targets.length > 1 ? `Questions saved for ${targets.length} wards` : "Questions saved",
      );
      await onSaved();
      onClose();
    } catch (err) {
      await onSaved();
      toast.error(err instanceof Error ? err.message : "Failed to save the questions");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`Locum questions — ${ward.name}`} onClose={onClose}>
      <form onSubmit={save} className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Asked when a locum shift is requested for this ward, and shown to whoever reviews the
          request. Requests already made keep the questions they were asked.
        </p>

        {copySources.length > 0 && (
          <label className="grid gap-1 text-sm">
            <span className="font-medium">Copy questions from another ward</span>
            <select
              className={input}
              value=""
              onChange={(e) => {
                const source = copySources.find((w) => w.id === e.target.value);
                if (source?.locum_questions) setQuestions(source.locum_questions);
              }}
            >
              <option value="">Choose a ward…</option>
              {copySources.map((w) => (
                <option key={w.id} value={w.id}>
                  {label(w)}
                </option>
              ))}
            </select>
          </label>
        )}

        {questions.length === 0 ? (
          <p className="rounded-md border border-dashed p-4 text-center text-sm text-muted-foreground">
            No questions. Requests for this ward are sent without an assessment.
          </p>
        ) : (
          <ol className="space-y-3">
            {questions.map((q, i) => (
              <li key={q.id} className="space-y-2 rounded-lg border p-3">
                <div className="flex items-center gap-1">
                  <input
                    aria-label={`Question ${i + 1}`}
                    className={input}
                    value={q.question}
                    maxLength={200}
                    placeholder="e.g. How many patients are on the ward?"
                    onChange={(e) => edit(q.id, { question: e.target.value })}
                  />
                  <button
                    type="button"
                    aria-label={`Move question ${i + 1} up`}
                    className={iconButton}
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Move question ${i + 1} down`}
                    className={iconButton}
                    disabled={i === questions.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove question ${i + 1}`}
                    className={`${iconButton} text-destructive hover:text-destructive`}
                    onClick={() => setQuestions((list) => list.filter((v) => v.id !== q.id))}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-4 text-sm">
                  <label className="flex items-center gap-2">
                    Answer
                    <select
                      className="h-8 rounded-md border bg-card px-2 text-sm"
                      value={q.type}
                      onChange={(e) => edit(q.id, { type: e.target.value as LocumQuestionType })}
                    >
                      {Object.entries(QUESTION_TYPE_LABELS).map(([value, text]) => (
                        <option key={value} value={value}>
                          {text}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={q.required}
                      onChange={(e) => edit(q.id, { required: e.target.checked })}
                    />
                    Must be answered
                  </label>
                </div>
              </li>
            ))}
          </ol>
        )}
        <button
          type="button"
          disabled={questions.length >= MAX_LOCUM_QUESTIONS}
          onClick={() => setQuestions((list) => [...list, newQuestion()])}
          className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
        >
          <Plus className="h-4 w-4" /> Add question
        </button>

        {others.length > 0 && (
          <details className="rounded-lg border p-3 text-sm">
            <summary className="cursor-pointer font-medium">
              Use the same questions for other wards
              {alsoFor.length > 0 && ` (${alsoFor.length} selected)`}
            </summary>
            <p className="mt-2 text-xs text-muted-foreground">
              Replaces the questions of every ward ticked here.
            </p>
            <div className="mt-2 max-h-48 space-y-1 overflow-y-auto">
              {others.map((w) => (
                <label key={w.id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={alsoFor.includes(w.id)}
                    onChange={(e) =>
                      setAlsoFor((ids) =>
                        e.target.checked ? [...ids, w.id] : ids.filter((id) => id !== w.id),
                      )
                    }
                  />
                  {label(w)}
                </label>
              ))}
            </div>
          </details>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-2">
          {ward.original_questions_available && !ward.original_locum_questions && (
            <button
              type="button"
              disabled={busy}
              onClick={restoreOriginal}
              className="mr-auto h-9 rounded-md border bg-card px-4 text-sm disabled:opacity-50"
            >
              Use standard questions
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="h-9 rounded-md border bg-card px-4 text-sm"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm text-primary-foreground disabled:opacity-50"
          >
            {busy && <Loader2 className="h-3 w-3 animate-spin" />} Save questions
          </button>
        </div>
      </form>
    </Modal>
  );
}
