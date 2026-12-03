CREATE TABLE dish_discards (
  id uuid PRIMARY KEY,
  unit_id text NOT NULL REFERENCES business_units(id),
  breakage_date date NOT NULL,
  dish_name text NOT NULL,
  prepared integer NOT NULL CHECK (prepared > 0),
  sold integer NOT NULL CHECK (sold >= 0),
  discarded integer NOT NULL CHECK (discarded > 0 AND sold + discarded <= prepared),
  quantity_kg numeric(12,3) NOT NULL CHECK (quantity_kg > 0),
  unit_cost_cents bigint CHECK (unit_cost_cents >= 0),
  presentation text NOT NULL,
  surplus_reason text,
  strategy text,
  result_note text,
  responsible text NOT NULL,
  created_by text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dish_discards_by_date ON dish_discards(unit_id,breakage_date);
CREATE TABLE dish_discard_photos (
  id uuid PRIMARY KEY,
  discard_id uuid NOT NULL REFERENCES dish_discards(id) ON DELETE CASCADE,
  mime_type text NOT NULL,
  image_bytes bytea NOT NULL
);
CREATE INDEX dish_discard_photos_by_discard ON dish_discard_photos(discard_id);

CREATE VIEW breakage_entries AS
SELECT id,unit_id,breakage_date,quantity_kg,unit_cost_cents,notes,responsible,'other'::text kind
FROM daily_breakages
UNION ALL
SELECT id::text,unit_id,breakage_date,quantity_kg,unit_cost_cents,dish_name,responsible,'dish'::text
FROM dish_discards;
