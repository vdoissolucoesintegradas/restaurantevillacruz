ALTER TABLE expenses ADD COLUMN buyer_id text REFERENCES launch_responsibles(id);
