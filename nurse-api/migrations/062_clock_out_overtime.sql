-- Manual clock-out (portal setting shift_end_settings.mode = 'manual'):
-- the real clock-out time, why it was late, and overtime awaiting review.
-- ended_at / hours_logged keep meaning the credited (scheduled) part of the
-- shift; time past the scheduled end is overtime, reviewed separately.
ALTER TABLE shift_logs ADD COLUMN IF NOT EXISTS actual_ended_at TIMESTAMPTZ;
-- nurse: clocked out themselves; manager: ended by a manager; auto: closed at
-- the scheduled end (automatic mode); not_clocked_out: closed by the system
-- because nobody clocked out (manual mode).
ALTER TABLE shift_logs ADD COLUMN IF NOT EXISTS end_method TEXT;
ALTER TABLE shift_logs ADD COLUMN IF NOT EXISTS late_clock_out_reason TEXT;
ALTER TABLE shift_logs ADD COLUMN IF NOT EXISTS overtime_minutes INTEGER;
ALTER TABLE shift_logs ADD COLUMN IF NOT EXISTS overtime_status TEXT;
ALTER TABLE shift_logs ADD COLUMN IF NOT EXISTS overtime_approved_minutes INTEGER;
ALTER TABLE shift_logs ADD COLUMN IF NOT EXISTS overtime_reviewed_by UUID;
ALTER TABLE shift_logs ADD COLUMN IF NOT EXISTS overtime_reviewed_at TIMESTAMPTZ;
ALTER TABLE shift_logs ADD COLUMN IF NOT EXISTS overtime_review_note TEXT;

ALTER TABLE shift_logs DROP CONSTRAINT IF EXISTS shift_logs_end_method_check;
ALTER TABLE shift_logs ADD CONSTRAINT shift_logs_end_method_check
  CHECK (end_method IN ('nurse', 'manager', 'auto', 'not_clocked_out'));
ALTER TABLE shift_logs DROP CONSTRAINT IF EXISTS shift_logs_overtime_status_check;
ALTER TABLE shift_logs ADD CONSTRAINT shift_logs_overtime_status_check
  CHECK (overtime_status IN ('pending', 'approved', 'rejected'));
ALTER TABLE shift_logs DROP CONSTRAINT IF EXISTS shift_logs_overtime_minutes_check;
ALTER TABLE shift_logs ADD CONSTRAINT shift_logs_overtime_minutes_check
  CHECK (overtime_minutes IS NULL OR overtime_minutes > 0);
ALTER TABLE shift_logs DROP CONSTRAINT IF EXISTS shift_logs_overtime_approved_check;
ALTER TABLE shift_logs ADD CONSTRAINT shift_logs_overtime_approved_check
  CHECK (overtime_approved_minutes IS NULL OR overtime_approved_minutes >= 0);

-- The Reports page lists late clock-outs and overtime by date.
CREATE INDEX IF NOT EXISTS shift_logs_clock_out_review_idx
  ON shift_logs (shift_date)
  WHERE overtime_status IS NOT NULL OR late_clock_out_reason IS NOT NULL
     OR end_method = 'not_clocked_out';
