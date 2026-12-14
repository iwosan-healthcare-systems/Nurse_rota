-- Each ward's own locum request questions, set on the Wards page:
-- [{ id, question, type: number|yes_no|text, required }].
-- NULL: not set. Lagoon's wards then ask its original census questions
-- (lib/ward-assessment.js); other hospitals' wards ask nothing. [] asks nothing.
ALTER TABLE wards ADD COLUMN IF NOT EXISTS locum_questions JSONB;
ALTER TABLE wards DROP CONSTRAINT IF EXISTS wards_locum_questions_check;
ALTER TABLE wards ADD CONSTRAINT wards_locum_questions_check
  CHECK (locum_questions IS NULL OR jsonb_typeof(locum_questions) = 'array');

-- Answers to a ward's own questions, with each question as it was asked:
-- [{ id, question, type, answer }]. NULL for requests with the original questions.
ALTER TABLE locum_requests ADD COLUMN IF NOT EXISTS assessment_answers JSONB;
-- Only the original questions ask for this.
ALTER TABLE locum_requests ALTER COLUMN nurses_in_ward DROP NOT NULL;
