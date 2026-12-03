ALTER TABLE expenses
  ADD COLUMN secondary_business_object text,
  ADD COLUMN secondary_business_object_cents bigint,
  ADD CONSTRAINT expense_category_split_valid CHECK (
    (secondary_business_object IS NULL AND secondary_business_object_cents IS NULL)
    OR (business_object IS NOT NULL AND secondary_business_object IS NOT NULL
      AND secondary_business_object <> business_object
      AND secondary_business_object_cents IS NOT NULL
      AND secondary_business_object_cents > 0 AND secondary_business_object_cents < total_cents)
  );
