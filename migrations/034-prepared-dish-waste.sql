-- Separate prepared dishes from ingredient stock losses and daily breakages.
CREATE TABLE IF NOT EXISTS prepared_dish_waste (
  id text PRIMARY KEY,
  unit_id text NOT NULL REFERENCES business_units(id),
  waste_date date NOT NULL,
  product_id text REFERENCES products(id),
  dish_name text NOT NULL,
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  status text NOT NULL CHECK (status IN ('unsold','discarded')),
  presentation text NOT NULL CHECK (presentation IN ('good','adequate','poor')),
  reason text NOT NULL,
  marketing_strategy text,
  presentation_strategy text,
  average_cost_cents bigint,
  unit_cost_cents bigint NOT NULL CHECK (unit_cost_cents >= 0),
  cost_override_reason text,
  photos jsonb NOT NULL DEFAULT '[]'::jsonb,
  responsible_id text REFERENCES launch_responsibles(id),
  created_by text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS prepared_dish_waste_unit_date_idx ON prepared_dish_waste(unit_id,waste_date DESC);
