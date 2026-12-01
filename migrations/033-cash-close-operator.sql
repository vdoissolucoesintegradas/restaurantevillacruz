-- Keep the selected closing operator separate from the authenticated user.
ALTER TABLE cash_sessions
  ADD COLUMN IF NOT EXISTS close_responsible_name text,
  ADD COLUMN IF NOT EXISTS close_responsible_role text;
