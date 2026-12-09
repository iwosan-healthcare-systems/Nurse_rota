-- Staff gender, used only when a hospital turns on the gender-mix rota
-- features (portal setting gender_balance): colour coding, the male/female
-- count per shift and the "no male nurse" warning. Unset until recorded.
ALTER TABLE nurses ADD COLUMN IF NOT EXISTS gender TEXT;
ALTER TABLE nurses DROP CONSTRAINT IF EXISTS nurses_gender_check;
ALTER TABLE nurses ADD CONSTRAINT nurses_gender_check CHECK (gender IN ('male', 'female'));
