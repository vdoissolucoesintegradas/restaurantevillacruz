ALTER TABLE sales
  ADD COLUMN launch_responsible_id text REFERENCES launch_responsibles(id) ON DELETE SET NULL,
  ADD COLUMN responsible_name text,
  ADD COLUMN responsible_role text;
